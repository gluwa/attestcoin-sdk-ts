import { appendFileSync } from 'fs';
import { isRateLimitError } from '../utils/rate-limit';
import { DecodeCheckFailure } from './decode-failure';

/**
 * Report exhausted throttling as incomplete; decoding, proof, gas and network
 * errors still fail. On failure, writes `status=failed` and a short
 * `failure-reason` step output (e.g. 'Proof rejected') for the Slack alert.
 */
export async function runDecodeCheck(check: () => Promise<void>): Promise<'complete' | 'rate-limited'> {
  let status: 'complete' | 'rate-limited' = 'complete';
  let summary = 'Decode check completed. See the log for proof coverage and gas measurements.';
  try {
    await check();
  } catch (error) {
    // The decoder retries each remote read before an error reaches here. Only
    // explicit RPC throttling or HTTP 429 makes the result inconclusive.
    if (!isRateLimitError(error)) {
      const reason = error instanceof DecodeCheckFailure ? error.reason : 'Unexpected error';
      if (process.env.GITHUB_OUTPUT) {
        appendFileSync(process.env.GITHUB_OUTPUT, `status=failed\nfailure-reason=${reason}\n`);
      }
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Decode check failed: ${reason}. See the log for details.\n`);
      }
      throw error;
    }
    status = 'rate-limited';
    summary = 'Decode check incomplete: RPC/API rate-limit retries exhausted. The sample was not fully checked.';
    console.warn(`::warning::${summary}`);
  }

  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `status=${status}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  return status;
}
