import { mkdirSync, writeFileSync } from 'fs';
import { Block, WebSocketProvider, TransactionReceipt, type WebSocketLike } from 'ethers';
import { abiEncode } from '../encoding/abi';
import { getTransactionWithRaw } from '../encoding';
import { rateLimit } from '../utils';

/**
 * WebSocketProvider that holds every JSON-RPC request back until `limiter` gives
 * it a slot. Without it, every transaction in a block is fetched at once, which
 * can burst past the per-second limit of plans like QuickNode's.
 */
class RateLimitedWebSocketProvider extends WebSocketProvider {
  constructor(
    url: string,
    private readonly limiter: rateLimit.RequestRateLimiter,
  ) {
    super(url);
  }

  async send(method: string, params: Array<any> | Record<string, any>): Promise<any> {
    await this.limiter.wait();
    return super.send(method, params);
  }
}

/**
 * Builds the RPC limiter from RPC_MAX_REQUESTS_PER_SECOND; unset means unlimited.
 */
function rateLimiterFromEnv(): rateLimit.RequestRateLimiter {
  const raw = process.env.RPC_MAX_REQUESTS_PER_SECOND;
  return new rateLimit.RequestRateLimiter(raw ? Number(raw) : 0);
}

/**
 * Reads ENCODE_DEPTH: how many blocks behind the head to encode. For every new
 * head N the block N - ENCODE_DEPTH is encoded instead, so the blocks handed to
 * decode-blocks are old enough to be attested already and their proofs exist.
 * Unset means 0, i.e. encode the head itself.
 */
function encodeDepthFromEnv(): number {
  const raw = process.env.ENCODE_DEPTH;
  if (!raw) {
    return 0;
  }

  const depth = Number(raw);
  if (!Number.isInteger(depth) || depth < 0) {
    throw new Error(`ENCODE_DEPTH must be a non-negative integer, got '${raw}'`);
  }

  return depth;
}

/**
 * Sepolia and Ethereum add a block every ~12s, so a minute without a new head, or spent on one
 * block, means the RPC has stalled. Well inside the step timeout, so a stall fails the run with
 * this message even when it starts just before TIMEOUT_MINUTES runs out. Same as the Rust encoder.
 */
const BLOCK_FETCH_TIMEOUT_MS = 60_000;

/** Fails the run as a block fetch timeout, annotated so GitHub shows why on the run page. */
function failBlockFetchTimeout(detail: string): never {
  console.log(`::error title=Block fetch timeout::${detail}`);
  console.error(`Error: block fetch timeout: ${detail}`);
  process.exit(1);
}

/**
 * Gets all transaction receipts for a given block using regular Infura/compatible RPC format.
 * Uses hexadecimal block number format (e.g., "0x1a2b3c").
 *
 * @param rpc - The ethers JsonRpcApiProvider instance
 * @param block - The block to get receipts for
 * @returns Array of transaction receipts for the block
 */
async function getBlockReceipts(rpc: WebSocketProvider, block: Block): Promise<TransactionReceipt[]> {
  // Regular Infura/compatible RPC takes block number as hexadecimal string
  const finalBlockNumber = `0x${block.number.toString(16)}`;

  // Call the RPC method to get all receipts for the block
  const receiptsRaw: Array<any> = await rpc.send('eth_getBlockReceipts', [finalBlockNumber]);

  // Wrap raw receipts into proper TransactionReceipt objects
  const receipts = receiptsRaw.map((r) => {
    const receipt = rpc._wrapTransactionReceipt(r, rpc._network);
    return receipt;
  });

  return receipts;
}

// cost 80 or 160 credits depnding on arguments
async function encodeTransaction(
  provider: WebSocketProvider,
  txHash: string,
  receipt: TransactionReceipt | null,
): Promise<string> {
  // 80 credits
  const transaction = await getTransactionWithRaw(provider, txHash);

  if (receipt === null) {
    // 80 credits
    receipt = await provider.getTransactionReceipt(txHash);
  }
  const encodedData = abiEncode({ kind: 'ethereum', tx: transaction!, rx: receipt! });
  return encodedData.abi;
}

async function encodeAndWriteToDisk(
  pathToStoreJson: string,
  provider: WebSocketProvider,
  blockNumber: number,
  txHash: string,
  receipt: TransactionReceipt | null,
) {
  const encodedData = await encodeTransaction(provider, txHash, receipt);

  // No size limit here: whether a transaction is too large to prove is judged
  // by decode-blocks, whose dry run of the proof submission runs out of gas if
  // it is. Real oversized transactions seen by this script are listed in
  // tests/common/large-transactions.ts.
  writeFileSync(`${pathToStoreJson}/${blockNumber}/${txHash}.txt`, encodedData + '\n', {
    flag: 'w',
  });
}

// https://docs.metamask.io/services/get-started/pricing/credit-cost#standard-ethereum-compliant-methods
// cost: (80 + 160 * <txns in block>)
async function blockHandler(
  prefix: string,
  provider: WebSocketProvider,
  blockNumber: number,
  pathToStoreJson: string,
): Promise<void> {
  console.log(`new ${prefix} --- ${blockNumber}`);

  mkdirSync(`${pathToStoreJson}/${blockNumber}`, { recursive: true });

  // cost: 80 credits
  const block = await provider.getBlock(blockNumber);
  const txHashes = block?.transactions || [];

  if (txHashes?.length >= 13) {
    // optimize RPC cost by fetching all receipts at once
    const receipts = await getBlockReceipts(provider, block!);

    await Promise.all(
      receipts.map(async (receipt) => {
        await encodeAndWriteToDisk(pathToStoreJson, provider, blockNumber, receipt.hash, receipt);
      }),
    );
  } else {
    // loop over each transaction and fetch its receipt via explicit RPC call
    await Promise.all(
      txHashes.map(async (txHash) => {
        await encodeAndWriteToDisk(pathToStoreJson, provider, blockNumber, txHash, null);
      }),
    );
  }

  console.log(`<<< done encoding ${txHashes?.length} transactions in block ${blockNumber}`);
}

async function encodeBlocks(rpcUrl: string, pathToStoreJson: string): Promise<void> {
  const start = Date.now();
  const timeoutMinutes = parseInt(process.env.TIMEOUT_MINUTES || '2');
  const limiter = rateLimiterFromEnv();
  const depth = encodeDepthFromEnv();
  console.log(`=== starting with timeout ${timeoutMinutes} mins ...`);
  console.log(`=== RPC rate limit: ${limiter.enabled ? `${limiter.maxRequestsPerSecond} req/s` : 'none'}`);
  console.log(`=== encoding ${depth} blocks behind the head`);

  mkdirSync(pathToStoreJson, { recursive: true });

  const provider = new RateLimitedWebSocketProvider(rpcUrl, limiter);

  // ethers neither reconnects nor reports a closed socket, so without this the run would
  // only notice through the head timeout below.
  (provider.websocket as WebSocketLike & { onclose: ((event: { code: number }) => void) | null }).onclose = (event) => {
    console.error(`Error: the RPC closed the new block subscription (WebSocket close code ${event.code})`);
    process.exit(1);
  };

  let lastHead: number | undefined;
  let headTimer: NodeJS.Timeout | undefined;
  const awaitNextHead = () => {
    clearTimeout(headTimer);
    headTimer = setTimeout(() => {
      const since = lastHead === undefined ? 'subscribing' : `head ${lastHead}`;
      failBlockFetchTimeout(`no new head from the RPC within ${BLOCK_FETCH_TIMEOUT_MS / 1000}s of ${since}`);
    }, BLOCK_FETCH_TIMEOUT_MS);
  };
  awaitNextHead();

  // Fire the event whenever the block changes.
  // We can also fire on 'safe' or 'finalized' blocks
  provider.on('block', async (headNumber: number) => {
    lastHead = headNumber;
    awaitNextHead();

    // The head only tells us a new block exists; encoding an older one costs the
    // same RPC calls, since every block is fetched by number anyway.
    const blockNumber = headNumber - depth;
    // Unlike the RPC errors caught below, a stalled fetch fails the whole run.
    const blockTimer = setTimeout(
      () =>
        failBlockFetchTimeout(`fetching and encoding block ${blockNumber} took over ${BLOCK_FETCH_TIMEOUT_MS / 1000}s`),
      BLOCK_FETCH_TIMEOUT_MS,
    );
    try {
      if (blockNumber < 0) {
        console.log(`... head ${headNumber} is fewer than ${depth} blocks from genesis; nothing to encode yet`);
      } else {
        // cost: (80 + 160 * <txns in block>)
        await blockHandler(`block (head ${headNumber})`, provider, blockNumber, pathToStoreJson);
      }
    } catch (err) {
      // A transient RPC error (e.g. `-32000 internal error` from the upstream
      // provider) should not kill the whole run. Log it and move on to the
      // next block — we'd rather skip one block than abort 60 minutes of work.
      console.error(`!!! skipping block ${blockNumber} due to error:`, err);
    } finally {
      clearTimeout(blockTimer);
    }

    if (Math.floor((Date.now() - start) / 60000) >= timeoutMinutes) {
      console.log(`=== ${timeoutMinutes} mins timeout reached. exiting ...`);
      process.exit(0);
    }
  });
}

if (process.argv.length < 4) {
  console.error('node dist/bin/encode-blocks.js <ws://ethRpcUrl> <pathToStoreJson>');
  process.exit(1);
}

const rpcUrl = process.argv[2] || 'ws://127.0.0.1:8545';
const pathToStoreJson = process.argv[3];

encodeBlocks(rpcUrl, pathToStoreJson).catch((reason) => {
  console.error(reason);
  process.exit(1);
});
