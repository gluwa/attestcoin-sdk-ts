import { describe, expect, jest, test } from '@jest/globals';
import {
  classifyCallError,
  DecodeCheckFailure,
  toDecodeCheckFailure,
  withRemoteRetry,
} from '../../src/bin/decode-failure';
import { sampleWithLargest } from '../../src/bin/decode-policy';

// Error shapes captured from cc3-devnet (2026-11-30) for verifyAndEmit estimateGas.
const outOfGas = Object.assign(new Error('missing revert data'), {
  code: 'CALL_EXCEPTION',
  shortMessage: 'missing revert data',
  info: { error: { code: -32603, message: 'gas required exceeds allowance 75000000' } },
});
const proofRejected = Object.assign(new Error('execution reverted: "Merkle proof validation failed"'), {
  code: 'CALL_EXCEPTION',
  shortMessage: 'execution reverted: "Merkle proof validation failed"',
  data: '0x08c379a0',
  info: {
    error: {
      code: -32603,
      message: 'VM Exception while processing transaction: revert Merkle proof validation failed',
    },
  },
});
const rateLimited = Object.assign(new Error('missing revert data'), {
  code: 'CALL_EXCEPTION',
  info: { error: { code: -32029, message: 'Rate limit exceeded' } },
});
const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
const gatewayDown = Object.assign(new Error('Request failed with status code 503'), {
  isAxiosError: true,
  code: 'ERR_BAD_RESPONSE',
  response: { status: 503 },
});

describe('classifyCallError', () => {
  test.each([
    ['out of gas', outOfGas, 'out-of-gas'],
    ['a rejected proof', proofRejected, 'reverted'],
    ['rate limiting, which also looks like a CALL_EXCEPTION', rateLimited, 'rate-limited'],
    ['a refused connection', refused, 'network'],
    ['a gateway error', gatewayDown, 'network'],
    ['an ethers timeout', { code: 'TIMEOUT' }, 'network'],
    ['anything else', new Error('boom'), 'unknown'],
  ])('recognises %s', (_, error, kind) => {
    expect(classifyCallError(error)).toBe(kind);
  });
});

describe('toDecodeCheckFailure', () => {
  const reasonOf = (error: unknown, call: Parameters<typeof toDecodeCheckFailure>[1]) => {
    const failure = toDecodeCheckFailure(error, call, 'source tx 0xabc (block 1)');
    return failure instanceof DecodeCheckFailure ? failure.reason : failure;
  };

  test('out of gas is an overrun gas budget, whichever call ran out', () => {
    expect(reasonOf(outOfGas, 'verifyAndEmit')).toBe('Overran gas budget');
    expect(reasonOf(outOfGas, 'decode')).toBe('Overran gas budget');
  });

  test('a revert is a rejected proof for verifyAndEmit and a decoding failure for the decoder', () => {
    expect(reasonOf(proofRejected, 'verifyAndEmit')).toBe('Proof rejected');
    expect(reasonOf(proofRejected, 'decode')).toBe('Decoding reverted');
  });

  test('network errors name what could not be reached', () => {
    expect(reasonOf(refused, 'prover')).toBe('Prover unreachable');
    expect(reasonOf(refused, 'verifyAndEmit')).toBe('Creditcoin RPC unreachable');
  });

  test('keeps the node message so the log says why', () => {
    const failure = toDecodeCheckFailure(outOfGas, 'verifyAndEmit', 'source tx 0xabc (block 1)') as Error;
    expect(failure.message).toContain('gas required exceeds allowance 75000000');
    expect(failure.message).toContain('source tx 0xabc');
  });

  test('leaves rate limiting and unknown errors untouched', () => {
    expect(toDecodeCheckFailure(rateLimited, 'verifyAndEmit', 'x')).toBe(rateLimited);
    const unknown = new Error('boom');
    expect(toDecodeCheckFailure(unknown, 'verifyAndEmit', 'x')).toBe(unknown);
  });
});

describe('withRemoteRetry', () => {
  const failingThen = (failures: number, error: unknown) =>
    jest.fn(async () => {
      if (failures-- > 0) throw error;
      return 'ok';
    });

  test('retries network errors until they clear', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const op = failingThen(2, refused);
    await expect(withRemoteRetry('t', op, { startingDelayMs: 1 })).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(3);
  });

  test('gives up on a network error once the attempts run out', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const op = failingThen(Infinity, refused);
    await expect(withRemoteRetry('t', op, { numOfAttempts: 3, startingDelayMs: 1 })).rejects.toBe(refused);
    expect(op).toHaveBeenCalledTimes(3);
  });

  test('retries rate limiting and reports it', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const onRateLimited = jest.fn();
    const op = failingThen(1, rateLimited);
    await expect(withRemoteRetry('t', op, { startingDelayMs: 1, onRateLimited })).resolves.toBe('ok');
    expect(onRateLimited).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['out of gas', outOfGas],
    ['a rejected proof', proofRejected],
  ])('does not retry %s', async (_, error) => {
    const op = failingThen(Infinity, error);
    await expect(withRemoteRetry('t', op, { startingDelayMs: 1 })).rejects.toBe(error);
    expect(op).toHaveBeenCalledTimes(1);
  });
});

describe('sampleWithLargest', () => {
  const size = (s: string) => s.length;

  test('always keeps the largest items and spreads the rest', () => {
    expect(sampleWithLargest(['a', 'bb', 'c', 'd', 'eeee'], size, 3, 1)).toEqual(['a', 'c', 'eeee']);
  });

  test('keeps everything when under the limit', () => {
    expect(sampleWithLargest(['a', 'bb'], size, 5, 1)).toEqual(['a', 'bb']);
  });

  test('fills the whole sample with the largest when asked to', () => {
    expect(sampleWithLargest(['a', 'bbb', 'cc', 'dddd'], size, 2, 5)).toEqual(['bbb', 'dddd']);
  });
});
