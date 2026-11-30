import Redis from "ioredis";
import { env } from "./env";

let lastLoggedAt = 0;

// Redis problems are logged at most once a minute, so an outage doesn't flood
// the terminal. Nothing in the app depends on Redis being up.
export const logRedisProblem = (context: string, err: unknown): void => {
  const now = Date.now();
  if (now - lastLoggedAt < 60_000) return;
  lastLoggedAt = now;
  console.error(
    `Redis (${context}):`,
    err instanceof Error ? err.message : err,
  );
};

// null when REDIS_URL isn't set. The options make Redis fail FAST instead of
// making requests wait: no queueing while disconnected, a short command
// timeout, and one retry at most.
export const redis: Redis | null = env.REDIS_URL
  ? new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      commandTimeout: 1500,
      connectTimeout: 5000,
      retryStrategy: (times) => Math.min(times * 500, 10_000),
    })
  : null;

if (redis) {
  redis.on("error", (err) => logRedisProblem("connection", err));
}

export const redisStatus = ():
  | "disabled"
  | "connected"
  | "connecting"
  | "error" => {
  if (!redis) return "disabled";
  if (redis.status === "ready") return "connected";
  if (["wait", "connecting", "connect", "reconnecting"].includes(redis.status))
    return "connecting";
  return "error";
};
