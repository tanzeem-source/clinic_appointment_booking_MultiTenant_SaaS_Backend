import crypto from "crypto";
import { Request, Response } from "express";
import { env } from "../config/env";
import { redis, logRedisProblem } from "../config/redis";

// Live updates over server-sent events (SSE): a one-way stream from the server
// to the browser. Each server keeps its own open streams in memory. With
// REALTIME_FANOUT=true and Redis available, events are also passed through
// Redis so streams held by OTHER running servers receive them too.

export const MAX_STREAMS_TOTAL = 500;
export const MAX_STREAMS_PER_IP = 10;
const HEARTBEAT_MS = 25_000;

const INSTANCE_ID = crypto.randomUUID();
const FANOUT_CHANNEL = "clinic-booking:realtime";

interface StreamClient {
  res: Response;
  ip: string;
  closed: boolean;
}

type Registry = Map<string, Set<StreamClient>>;

export const doctorStreams: Registry = new Map(); // key: doctor id
export const userStreams: Registry = new Map(); // key: user id

let totalStreams = 0;
const streamsPerIp = new Map<string, number>();

export type AvailabilityState =
  | "HELD"
  | "BOOKED"
  | "FREE"
  | "DAY_CLOSED"
  | "DAY_REOPENED"
  | "SCHEDULE_CHANGED"
  | "DOCTOR_CHANGED";

export interface AvailabilityChange {
  state: AvailabilityState;
  date?: string; // "YYYY-MM-DD"
  startTime?: string; // "HH:MM"
}

const writeEvent = (
  client: StreamClient,
  event: string,
  data: unknown,
): void => {
  try {
    client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // The connection is already gone; its 'close' handler cleans it up.
  }
};

// Starts an event stream on this response and registers it under `key`.
// Returns false, having written nothing, if a connection limit has been
// reached, so the caller can still send a normal error response.
export const openStream = (
  req: Request,
  res: Response,
  registry: Registry,
  key: string,
): boolean => {
  const ip = req.ip ?? "unknown";
  if (
    totalStreams >= MAX_STREAMS_TOTAL ||
    (streamsPerIp.get(ip) ?? 0) >= MAX_STREAMS_PER_IP
  ) {
    return false;
  }

  const client: StreamClient = { res, ip, closed: false };

  if (!registry.has(key)) registry.set(key, new Set());
  registry.get(key)!.add(client);
  totalStreams += 1;
  streamsPerIp.set(ip, (streamsPerIp.get(ip) ?? 0) + 1);

  // Use the RESPONSE's close event: it fires when the browser disconnects.
  // (The request's own close event can fire early on newer Node versions.)
  res.on("close", () => {
    if (client.closed) return;
    client.closed = true;

    const set = registry.get(key);
    if (set) {
      set.delete(client);
      if (set.size === 0) registry.delete(key);
    }

    totalStreams -= 1;
    const remaining = (streamsPerIp.get(ip) ?? 1) - 1;
    if (remaining <= 0) streamsPerIp.delete(ip);
    else streamsPerIp.set(ip, remaining);
  });

  res.status(200).set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // stops nginx-style proxies from holding events back
  });
  res.flushHeaders();
  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);

  res.write("retry: 5000\n\n"); // browsers reconnect after 5 seconds
  writeEvent(client, "ready", { at: new Date().toISOString() });

  return true;
};

// A comment line every 25 seconds keeps idle connections from being closed by
// proxies. unref() means this timer never keeps the process alive on its own.
const heartbeat = setInterval(() => {
  for (const registry of [doctorStreams, userStreams]) {
    for (const set of registry.values()) {
      for (const client of set) {
        try {
          client.res.write(": ping\n\n");
        } catch {
          // closed; cleaned up by its close handler
        }
      }
    }
  }
}, HEARTBEAT_MS);
heartbeat.unref();

const deliverLocal = (
  registry: Registry,
  key: string,
  event: string,
  message: unknown,
): void => {
  const set = registry.get(key);
  if (!set) return;
  for (const client of [...set]) writeEvent(client, event, message);
};

type StreamKind = "doctor" | "user";

const registryFor = (kind: StreamKind): Registry =>
  kind === "doctor" ? doctorStreams : userStreams;

const publish = (
  kind: StreamKind,
  key: string,
  event: string,
  payload: Record<string, unknown>,
): void => {
  try {
    const message = { ...payload, at: new Date().toISOString() };

    // Streams on THIS server get it immediately, whether or not Redis works.
    deliverLocal(registryFor(kind), key, event, message);

    // Streams on other servers get it through Redis, if fan-out is switched on.
    if (env.REALTIME_FANOUT && redis) {
      redis
        .publish(
          FANOUT_CHANNEL,
          JSON.stringify({ origin: INSTANCE_ID, kind, key, event, message }),
        )
        .catch((err) => logRedisProblem("live update fan-out", err));
    }
  } catch (err) {
    // Publishing is best-effort and must never break the request that caused it.
    console.error("Failed to publish a live update:", err);
  }
};

// Listens for events other servers published and delivers them to this
// server's open streams. Call once at startup. Does nothing unless Redis is
// configured and REALTIME_FANOUT=true. Events published while this server's
// Redis connection is down are not replayed.
export const startRealtimeFanout = (): void => {
  if (!redis || !env.REALTIME_FANOUT) return;

  // A subscribing connection can't be used for anything else, so it gets its
  // own, and it queues commands until connected.
  const subscriber = redis.duplicate({
    enableOfflineQueue: true,
    commandTimeout: undefined,
    maxRetriesPerRequest: null,
  });

  subscriber.on("error", (err) =>
    logRedisProblem("live update subscriber", err),
  );

  subscriber.on("message", (_channel, raw) => {
    try {
      const data = JSON.parse(raw);
      if (data.origin === INSTANCE_ID) return; // already delivered locally
      if (
        (data.kind !== "doctor" && data.kind !== "user") ||
        typeof data.key !== "string"
      )
        return;
      deliverLocal(
        registryFor(data.kind),
        data.key,
        String(data.event),
        data.message,
      );
    } catch (err) {
      console.error("Ignored a malformed live update from Redis:", err);
    }
  });

  subscriber
    .subscribe(FANOUT_CHANNEL)
    .catch((err) => logRedisProblem("live update subscribe", err));
  console.log("Live updates are shared through Redis.");
};

// Tell everyone watching this doctor that something about their availability
// changed. Call it AFTER the database commit, never inside a transaction.
export const publishDoctorChange = (
  doctorId: string,
  change: AvailabilityChange,
): void => publish("doctor", doctorId, "availability", { doctorId, ...change });

// Nudge one user's inbox. Only a type is sent; the message itself is read from
// the inbox endpoint. Call it AFTER the database commit.
export const publishToUser = (
  userId: string,
  payload: { type: string },
): void => publish("user", userId, "notification", payload);
