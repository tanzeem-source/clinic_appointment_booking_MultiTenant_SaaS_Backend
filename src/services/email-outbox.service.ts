import { pool } from "../config/db";
import { env } from "../config/env";
import { sendNotificationEmail, EmailSendError } from "./email.service";

// Notification emails are first written to the "EmailOutbox" table, in the same
// transaction as the notification itself. This worker sends them afterwards.
// It runs shortly after something is queued, once at startup and every few
// hours, and NOT on a constant timer, so the database can still go idle.

const MAX_ATTEMPTS = 5;
const BACKOFF_MINUTES = [1, 5, 30, 120]; // wait after attempt 1, 2, 3, 4
const LEASE_MINUTES = 5; // a claimed email isn't claimed again for this long
const BATCH_SIZE = 10;
const MAX_BATCHES_PER_RUN = 20;
const SEND_DELAY_MS = 3000; // lets the queuing transaction commit first
const SWEEP_MS = 6 * 60 * 60 * 1000;

interface OutboxRow {
  id: string;
  toEmail: string;
  title: string;
  body: string;
  attempts: number;
}

let timer: NodeJS.Timeout | null = null;
let timerAt = 0;
let running = false;
let runAgain = false;

// Wakes the worker after delayMs. If it is already due to wake sooner, that
// stays; otherwise the earlier time wins.
const schedule = (delayMs: number): void => {
  if (!env.EMAIL_MIRROR_NOTIFICATIONS) return;

  const at = Date.now() + delayMs;
  if (timer && timerAt <= at) return;
  if (timer) clearTimeout(timer);

  timerAt = at;
  timer = setTimeout(() => {
    timer = null;
    timerAt = 0;
    void runEmailOutbox();
  }, delayMs);
  timer.unref();
};

// Call this when an email has been queued. It runs a few seconds later, after
// the transaction that queued it has had time to commit.
export const kickEmailOutbox = (): void => schedule(SEND_DELAY_MS);

// Takes up to BATCH_SIZE due emails. In ONE statement it picks them (skipping
// any another server has locked) and pushes their next attempt time out, so
// two servers never send the same email, and a crash mid-send just means it
// becomes due again after the lease.
const claimDue = async (): Promise<OutboxRow[]> => {
  const result = await pool.query(
    `WITH due AS (
       SELECT id FROM "EmailOutbox"
       WHERE status = 'PENDING' AND "nextAttemptAt" <= NOW()
       ORDER BY "createdAt" ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE "EmailOutbox" o
     SET attempts = o.attempts + 1, "nextAttemptAt" = NOW() + make_interval(mins => $2)
     FROM due
     WHERE o.id = due.id
     RETURNING o.id, o."toEmail", o.title, o.body, o.attempts`,
    [BATCH_SIZE, LEASE_MINUTES],
  );
  return result.rows;
};

const deliver = async (row: OutboxRow): Promise<void> => {
  try {
    await sendNotificationEmail(row.toEmail, row.title, row.body);
    await pool.query(
      `UPDATE "EmailOutbox" SET status = 'SENT', "sentAt" = NOW(), "lastError" = NULL WHERE id = $1`,
      [row.id],
    );
  } catch (err) {
    const permanent = err instanceof EmailSendError ? err.permanent : false;
    const message = (err instanceof Error ? err.message : String(err)).slice(
      0,
      500,
    );

    if (permanent || row.attempts >= MAX_ATTEMPTS) {
      await pool.query(
        `UPDATE "EmailOutbox" SET status = 'FAILED', "lastError" = $2 WHERE id = $1`,
        [row.id, message],
      );
      console.error(
        `Notification email ${row.id} failed${permanent ? " for good" : " after several attempts"}: ${message}`,
      );
      return;
    }

    const wait =
      BACKOFF_MINUTES[Math.min(row.attempts - 1, BACKOFF_MINUTES.length - 1)];
    await pool.query(
      `UPDATE "EmailOutbox"
       SET "lastError" = $2, "nextAttemptAt" = NOW() + make_interval(mins => $3)
       WHERE id = $1`,
      [row.id, message, wait],
    );
  }
};

export const runEmailOutbox = async (): Promise<void> => {
  if (!env.EMAIL_MIRROR_NOTIFICATIONS) return;

  if (running) {
    runAgain = true;
    return;
  }
  running = true;

  try {
    // Records of old, finished emails are dropped after 30 days.
    await pool.query(
      `DELETE FROM "EmailOutbox" WHERE status IN ('SENT', 'FAILED') AND "createdAt" < NOW() - INTERVAL '30 days'`,
    );

    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      const rows = await claimDue();
      if (rows.length === 0) break;

      for (const row of rows) {
        try {
          await deliver(row);
        } catch (err) {
          // e.g. the database hiccuped while recording the result. The email's
          // lease runs out and it is picked up again.
          console.error("Failed to record the result of an email:", err);
        }
      }
    }

    // Wake again when the next waiting email (a retry) is due.
    const next = await pool.query(
      `SELECT MIN("nextAttemptAt") AS next FROM "EmailOutbox" WHERE status = 'PENDING'`,
    );
    if (next.rows[0]?.next) {
      schedule(
        Math.max(new Date(next.rows[0].next).getTime() - Date.now(), 1000),
      );
    }
  } catch (err) {
    console.error("Email outbox run failed:", err);
  } finally {
    running = false;
    if (runAgain) {
      runAgain = false;
      schedule(SEND_DELAY_MS);
    }
  }
};

// Call once at startup. Picks up anything left over from before a restart, and
// sweeps every few hours in case a queued email was missed.
export const startEmailOutbox = (): void => {
  if (!env.EMAIL_MIRROR_NOTIFICATIONS) return;

  schedule(10_000);
  const sweep = setInterval(() => schedule(1000), SWEEP_MS);
  sweep.unref();

  console.log("Notification emails are switched on.");
};
