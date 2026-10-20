import type { Redis } from 'ioredis';

/**
 * Per-mailbox throttle, atomic in Redis. A token bucket (capacity `burst`, refilled at one
 * token per `intervalMs`) caps the rate, and a randomised gap (`gapMs`, chosen by the caller
 * between the mailbox's min and max delay) spaces consecutive sends so they look human.
 * Returns 0 when the caller may send now, otherwise the milliseconds to wait.
 */
export const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local interval = tonumber(ARGV[3])
local gap = tonumber(ARGV[4])
local state = redis.call('HMGET', key, 'tokens', 'ts', 'gapUntil')
local tokens = tonumber(state[1]) or burst
local ts = tonumber(state[2]) or now
local gapUntil = tonumber(state[3]) or 0
if interval > 0 and now > ts then
  tokens = math.min(burst, tokens + (now - ts) / interval)
elseif interval <= 0 then
  tokens = burst
end
local wait = 0
if now < gapUntil then
  wait = gapUntil - now
elseif tokens < 1 then
  wait = math.ceil((1 - tokens) * interval)
end
if wait > 0 then
  redis.call('HSET', key, 'tokens', tokens, 'ts', math.max(now, ts))
  redis.call('PEXPIRE', key, 86400000)
  return wait
end
redis.call('HSET', key, 'tokens', tokens - 1, 'ts', math.max(now, ts), 'gapUntil', now + gap)
redis.call('PEXPIRE', key, 86400000)
return 0
`;

type WithThrottle = Redis & {
  rqThrottle(
    key: string,
    now: number,
    burst: number,
    intervalMs: number,
    gapMs: number,
  ): Promise<number>;
};

export function registerThrottle(redis: Redis): WithThrottle {
  const r = redis as WithThrottle;
  if (typeof r.rqThrottle !== 'function') {
    redis.defineCommand('rqThrottle', { numberOfKeys: 1, lua: TOKEN_BUCKET_LUA });
  }
  return r;
}

export interface ThrottleParams {
  minDelaySec: number;
  maxDelaySec: number;
  /** Bucket size: how many sends may happen back to back after an idle period. */
  burst?: number;
}

export async function takeToken(
  redis: Redis,
  key: string,
  p: ThrottleParams,
  nowMs: number,
  rand: () => number = Math.random,
): Promise<number> {
  const min = Math.max(0, p.minDelaySec) * 1000;
  const max = Math.max(min, p.maxDelaySec * 1000);
  const gap = Math.round(min + (max - min) * rand());
  return registerThrottle(redis).rqThrottle(key, nowMs, p.burst ?? 1, min, gap);
}
