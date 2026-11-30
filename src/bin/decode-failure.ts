/**
 * Classifies why a remote call made by `decode-blocks` failed, retries the
 * transient kinds, and turns the rest into a {@link DecodeCheckFailure} whose
 * short `reason` ends up in the Slack alert.
 *
 * Kept next to the script rather than in `src/utils`, so it stays out of the
 * SDK's public surface while remaining unit-testable.
 */
import { backOff, BackoffOptions } from 'exponential-backoff';
import { isRateLimitError } from '../utils/rate-limit';

/**
 * - `rate-limited`: the far end asked us to slow down
 * - `network`: the far end could not be reached, or answered with a gateway error
 * - `out-of-gas`: the dry run needs more gas than a Creditcoin block allows
 * - `reverted`: the contract rejected the call
 * - `unknown`: none of the above
 */
export type CallErrorKind = 'rate-limited' | 'network' | 'out-of-gas' | 'reverted' | 'unknown';

/** Error codes from Node, axios and ethers that mean the request never got a real answer. */
const NETWORK_ERROR_CODES = new Set([
  // Node sockets / DNS
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  // axios
  'ECONNABORTED',
  'ERR_NETWORK',
  // ethers
  'NETWORK_ERROR',
  'TIMEOUT',
  'SERVER_ERROR',
]);

/** Gateway statuses that say the service behind it is unreachable, not that the request was bad. */
const NETWORK_HTTP_STATUSES = new Set([502, 503, 504]);

/**
 * Message the Creditcoin node returns when `eth_estimateGas` cannot fit the call
 * under its gas cap (the block gas limit, unless the caller passed a lower one),
 * e.g. `gas required exceeds allowance 75000000`. ethers surfaces it as a
 * `CALL_EXCEPTION` with 'missing revert data' and nests the real message.
 */
const OUT_OF_GAS_PATTERN = /gas required exceeds allowance|out of gas/i;

type ErrorLike = {
  code?: unknown;
  message?: unknown;
  shortMessage?: unknown;
  response?: { status?: unknown };
  info?: { error?: { message?: unknown } };
  error?: { message?: unknown };
  cause?: { code?: unknown };
};

/**
 * The most specific message available: the node's own JSON-RPC error when ethers
 * wrapped one, else ethers' short message, else the plain message.
 *
 * @param error - the value caught from a provider, contract or axios call
 */
export function errorDetail(error: unknown): string {
  const e = (error ?? {}) as ErrorLike;
  const candidates = [e.info?.error?.message, e.error?.message, e.shortMessage, e.message];
  const found = candidates.find((candidate) => typeof candidate === 'string' && candidate.length > 0);
  return typeof found === 'string' ? found : String(error);
}

/**
 * Works out why a remote call failed.
 *
 * Order matters: devnet's rate limiting and out-of-gas both reach us as an
 * ethers `CALL_EXCEPTION`, the same code a genuine revert has, so they are told
 * apart by the node error ethers nests inside it before falling back to
 * `reverted`.
 *
 * @param error - the value caught from a provider, contract or axios call
 *
 * @example
 * ```ts
 * classifyCallError({ code: 'CALL_EXCEPTION', info: { error: { code: -32603, message: 'gas required exceeds allowance 75000000' } } });
 * // 'out-of-gas'
 * ```
 */
export function classifyCallError(error: unknown): CallErrorKind {
  if (isRateLimitError(error)) {
    return 'rate-limited';
  }

  const e = (error ?? {}) as ErrorLike;
  if (OUT_OF_GAS_PATTERN.test(errorDetail(error))) {
    return 'out-of-gas';
  }

  if (
    NETWORK_ERROR_CODES.has(e.code as string) ||
    NETWORK_ERROR_CODES.has(e.cause?.code as string) ||
    NETWORK_HTTP_STATUSES.has(e.response?.status as number)
  ) {
    return 'network';
  }

  if (e.code === 'CALL_EXCEPTION') {
    return 'reverted';
  }

  return 'unknown';
}

export interface RemoteRetryOptions {
  /** total attempts before giving up; delays double from `startingDelayMs`. Defaults to 7. */
  numOfAttempts?: number;
  /** first retry delay; defaults to 1s, giving ~1+2+4+8+16+32s of patience over 7 attempts */
  startingDelayMs?: number;
  /** called every time rate limiting is observed, e.g. to widen an AdaptivePacer */
  onRateLimited?: () => void;
}

/**
 * Runs `operation`, backing off and retrying while it fails with a rate limit or
 * a network error. Anything else is thrown on the first attempt, and the last
 * error is thrown once the attempts run out.
 *
 * Only wrap read-only, idempotent calls (`estimateGas`, `eth_call`, an HTTP
 * GET): a retry re-issues the operation verbatim.
 *
 * @param label - name used in the retry log line
 * @param operation - the call to run
 * @param opts - see {@link RemoteRetryOptions}
 */
export async function withRemoteRetry<T>(
  label: string,
  operation: () => Promise<T>,
  opts: RemoteRetryOptions = {},
): Promise<T> {
  const { numOfAttempts = 7, startingDelayMs = 1000, onRateLimited } = opts;
  const backOffOptions: BackoffOptions = {
    delayFirstAttempt: false,
    jitter: 'full',
    numOfAttempts,
    startingDelay: startingDelayMs,
    timeMultiple: 2,
    retry: (error: unknown, attempt: number) => {
      const kind = classifyCallError(error);
      const next = attempt < numOfAttempts ? `retrying (attempt ${attempt})` : `giving up after ${attempt} attempts`;
      if (kind === 'rate-limited') {
        onRateLimited?.();
        console.warn(`    ... rate limited on ${label}; ${next}`);
        return true;
      }
      if (kind === 'network') {
        console.warn(`    ... network error on ${label}: ${errorDetail(error)}; ${next}`);
        return true;
      }
      return false;
    },
  };

  return backOff(operation, backOffOptions);
}

/**
 * Short, human-readable reasons a decode check fails, reported to Slack.
 */
export type FailureReason =
  | 'Proof rejected'
  | 'Overran gas budget'
  | 'Decoding reverted'
  | 'Creditcoin RPC unreachable'
  | 'Prover unreachable'
  | 'Archiver not catching up'
  | 'Prover skipping attested blocks'
  | 'No encoded data';

/** A decode-check failure with a known cause, carrying the short reason for the alert. */
export class DecodeCheckFailure extends Error {
  constructor(
    public readonly reason: FailureReason,
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = 'DecodeCheckFailure';
  }
}

/** Which remote call failed, which decides how a revert or network error is reported. */
export type RemoteCall = 'verifyAndEmit' | 'decode' | 'prover' | 'rpc';

/**
 * Turns an error that survived {@link withRemoteRetry} into the failure the run
 * should report. Rate limiting is returned untouched so the run can still be
 * marked incomplete rather than failed, and so is anything unrecognised.
 *
 * @param error - the error thrown by the call
 * @param call - which call it was
 * @param context - what the call was for, e.g. 'source tx 0xabc in block 123'
 * @returns the error to throw
 *
 * @example
 * ```ts
 * try {
 *   await withRemoteRetry('verifyAndEmit estimateGas', () => verify.estimateGas(...args));
 * } catch (error) {
 *   throw toDecodeCheckFailure(error, 'verifyAndEmit', `source tx ${txHash}`);
 * }
 * ```
 */
export function toDecodeCheckFailure(error: unknown, call: RemoteCall, context: string): unknown {
  const detail = errorDetail(error);
  switch (classifyCallError(error)) {
    case 'out-of-gas':
      return new DecodeCheckFailure(
        'Overran gas budget',
        `${call} for ${context} needs more gas than a Creditcoin block allows (${detail})`,
      );
    case 'reverted':
      if (call === 'verifyAndEmit') {
        return new DecodeCheckFailure('Proof rejected', `verifyAndEmit rejected the proof for ${context} (${detail})`);
      }
      if (call === 'decode') {
        return new DecodeCheckFailure('Decoding reverted', `the decoder reverted on ${context} (${detail})`);
      }
      return error;
    case 'network':
      return new DecodeCheckFailure(
        call === 'prover' ? 'Prover unreachable' : 'Creditcoin RPC unreachable',
        `${call} for ${context} still failing after retries (${detail})`,
      );
    default:
      return error;
  }
}
