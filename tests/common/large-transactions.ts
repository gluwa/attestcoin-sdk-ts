/**
 * Large Ethereum mainnet transactions, by ABI-encoded size, worth reaching for
 * when testing anything that scales with transaction size (encoding, proof
 * generation and verification, decoding gas).
 *
 * These were collected while the encoding CI enforced a `MAX_ENCODED_SIZE`
 * limit on encoded transaction data, set at 503776 bytes after the
 * 0x181611bf... transaction below. That limit has since been dropped in favour
 * of judging size by whether the proof submission's dry run runs out of gas,
 * but the transactions remain a useful set of real, oversized inputs.
 *
 * `encodedSize` is the ABI-encoded size in bytes where it was recorded.
 */
export interface LargeTransaction {
  blockNumber: number;
  txHash: string;
  encodedSize?: number;
}

/** Largest first, where the size is known. */
export const LARGE_MAINNET_TRANSACTIONS: LargeTransaction[] = [
  // tripped MAX_ENCODED_SIZE in compare-encoding-ethereum run 46144171351 (2026-11-28)
  {
    blockNumber: 26513693,
    txHash: '0xb6b90bea16e8ad49e3c3c950b7dd7c47a5b45608c628ee9266a26b9666f4b5a3',
    encodedSize: 541024,
  },
  {
    blockNumber: 26513702,
    txHash: '0xe6e0fed387c517e604d225b43d9d8978a7411c3109ccfc5017359667222954fe',
    encodedSize: 541024,
  },
  // the largest observed when MAX_ENCODED_SIZE was last reviewed; left above the limit
  {
    blockNumber: 25631442,
    txHash: '0xb4548765a21c0aad6742e6198b4b28c6e42f896c9419890d0f4b67766d63e7c6',
    encodedSize: 530336,
  },
  // MAX_ENCODED_SIZE was set to this one's size (503776): the largest that fit
  {
    blockNumber: 25551628,
    txHash: '0x181611bff5f83dcf85cc45e06a453ee79a4ca1a697a1316030e655901c71bee8',
    encodedSize: 503776,
  },
  // smaller, but among the largest observed when the limit was first derived
  { blockNumber: 25551622, txHash: '0x296d83e8a0db263ad06422be8c6bd426c70785cc7c4f2b0b559eec5586e9da86' },
  { blockNumber: 25238768, txHash: '0x01ca130bf04e636d26ebdf0f6256a99894a6b474d4c016af74849c6a7572928d' },
  { blockNumber: 25238750, txHash: '0x343b91c47944693ed1cdf3c979bd7722ed9284320ff6069bcfd46c109d9c4199' },
  { blockNumber: 25238749, txHash: '0x5f60979ee18aba3f76122574e987f974fb1d7bacc372666f4b3f647236d54794' },
  { blockNumber: 25238746, txHash: '0xf2641f3bd13a111169c007205b3d1e7188201df3ae041991d2e1e3745ed1fb2d' },
];
