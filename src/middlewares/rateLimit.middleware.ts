import { Request, Response, NextFunction } from "express";
import { redis, logRedisProblem } from "../config/redis";

interface RateLimitOptions {
  // Part of the Redis key; give each limiter its own.
  prefix: string;
  windowMs: number;
  limit: number;
  message: string;
}

// Counts a hit and returns [count, milliseconds until the window ends]. One
// Redis command per request. The window starts at the first hit, like the
// in-memory limiter it replaces.
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

type RedisWithHit = {
  rateHit: (key: string, windowMs: number) => Promise<[number, number]>;
};

if (redis) {
  redis.defineCommand("rateHit", { numberOfKeys: 1, lua: HIT_SCRIPT });
}

// The fallback when Redis isn't configured or can't be reached: counts kept in
// this server's memory. Not shared between servers, and cleared on restart.
const local = new Map<string, { count: number; resetAt: number }>();

const hitLocal = (
  key: string,
  windowMs: number,
): { count: number; resetInMs: number } => {
  const now = Date.now();
  const entry = local.get(key);

  if (!entry || entry.resetAt <= now) {
    local.set(key, { count: 1, resetAt: now + windowMs });
    return { count: 1, resetInMs: windowMs };
  }

  entry.count += 1;
  return { count: entry.count, resetInMs: entry.resetAt - now };
};

const cleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of local) {
    if (entry.resetAt <= now) local.delete(key);
  }
}, 60_000);
cleanup.unref();

const hitRedis = async (
  key: string,
  windowMs: number,
): Promise<{ count: number; resetInMs: number } | null> => {
  if (!redis) return null;
  try {
    const [count, ttl] = await (redis as unknown as RedisWithHit).rateHit(
      key,
      windowMs,
    );
    return { count: Number(count), resetInMs: Math.max(Number(ttl), 0) };
  } catch (err) {
    logRedisProblem("rate limit", err);
    return null; // fall back to memory so requests are neither blocked nor unlimited
  }
};

// A rate limiter shared across servers when Redis is available. Same idea as
// express-rate-limit, counted per IP address.
export const createRateLimiter = ({
  prefix,
  windowMs,
  limit,
  message,
}: RateLimitOptions) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    const key = `rl:${prefix}:${req.ip ?? "unknown"}`;

    const { count, resetInMs } =
      (await hitRedis(key, windowMs)) ?? hitLocal(key, windowMs);
    const resetSeconds = Math.ceil(resetInMs / 1000);

    res.setHeader("RateLimit-Limit", String(limit));
    res.setHeader("RateLimit-Remaining", String(Math.max(limit - count, 0)));
    res.setHeader("RateLimit-Reset", String(resetSeconds));

    if (count > limit) {
      res.setHeader("Retry-After", String(resetSeconds));
      return res.status(429).json({ error: message });
    }

    next();
  };
};
