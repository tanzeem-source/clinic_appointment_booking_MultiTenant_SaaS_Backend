import { Request, Response, NextFunction } from "express";
import { env } from "../config/env";

interface CacheEntry {
  body: string;
  expiresAt: number;
}

// Kept in this server's memory, so it costs no Redis commands. A result that is
// up to SEARCH_CACHE_SECONDS old is fine for public search, so nothing needs to
// be shared between servers.
const store = new Map<string, CacheEntry>();
const MAX_ENTRIES = 500;

const pruneExpired = () => {
  const now = Date.now();
  for (const [key, entry] of store) {
    if (entry.expiresAt <= now) store.delete(key);
  }
};

// Caches successful GET responses for public endpoints. Only the listed query
// parameters form the key, so tacking random extras onto a URL can't create
// endless separate entries, and the same search written in a different order
// shares one. Never use this on a route that depends on who is logged in.
export const cacheResponse =
  (namespace: string, allowedParams: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const ttlMs = env.SEARCH_CACHE_SECONDS * 1000;
    if (ttlMs <= 0 || req.method !== "GET") return next();

    const parts: string[] = [];
    for (const name of [...allowedParams].sort()) {
      const value = req.query[name];
      if (typeof value === "string" && value !== "")
        parts.push(`${name}=${value}`);
    }
    const key = `${namespace}?${parts.join("&")}`;

    const hit = store.get(key);
    if (hit && hit.expiresAt > Date.now()) {
      res.setHeader("X-Cache", "HIT");
      return res.status(200).type("application/json").send(hit.body);
    }

    // Wrap res.json so a successful response is remembered on its way out.
    // Errors (validation failures and so on) are never cached.
    const originalJson = res.json.bind(res);
    res.json = (body: unknown) => {
      if (res.statusCode === 200) {
        if (store.size >= MAX_ENTRIES) {
          pruneExpired();
          if (store.size >= MAX_ENTRIES) {
            const oldest = store.keys().next().value;
            if (oldest !== undefined) store.delete(oldest);
          }
        }
        store.set(key, {
          body: JSON.stringify(body),
          expiresAt: Date.now() + ttlMs,
        });
      }
      res.setHeader("X-Cache", "MISS");
      return originalJson(body);
    };

    next();
  };
