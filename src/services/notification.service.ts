import { PoolClient } from "pg";
import { env } from "../config/env";
import { kickEmailOutbox } from "./email-outbox.service";

// Add new types here as features arrive. "type" is plain text in the
// database, so adding one never needs a migration.
export type NotificationType =
  | "BOOKING_CONFIRMED"
  | "REVIEW_REQUEST"
  | "DOCTOR_UNAVAILABLE"
  | "APPOINTMENT_RESTORED"
  | "BOOKING_RESCHEDULED"
  | "BOOKING_CANCELLED";

export interface NewNotification {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

// Queues an email copy of a notification, inside the same transaction. It sits
// behind its own savepoint, so if queuing the email ever fails, only the email
// is lost: the notification itself (and the booking, refund or whatever the
// caller is doing) carries on. It's skipped for people who turned email
// notifications off, for deactivated accounts, and when the feature is off.
const queueEmailCopy = async (
  client: PoolClient,
  userId: string,
  title: string,
  body: string,
): Promise<void> => {
  if (!env.EMAIL_MIRROR_NOTIFICATIONS) return;

  try {
    await client.query("SAVEPOINT email_copy");
  } catch (err) {
    console.error("Could not queue an email copy of a notification:", err);
    return;
  }

  try {
    await client.query(
      `INSERT INTO "EmailOutbox" ("userId", "toEmail", title, body)
       SELECT id, email, $2, $3
       FROM "User"
       WHERE id = $1 AND "emailNotifications" = TRUE AND "isActive" = TRUE`,
      [userId, title, body],
    );
    await client.query("RELEASE SAVEPOINT email_copy");
    kickEmailOutbox(); // sends a few seconds later, after the transaction has committed
  } catch (err) {
    await client
      .query("ROLLBACK TO SAVEPOINT email_copy")
      .catch(() => undefined);
    console.error("Failed to queue an email copy of a notification:", err);
  }
};

// Takes a client so the caller can run it inside its own transaction.
export const createNotification = async (
  client: PoolClient,
  n: NewNotification,
): Promise<void> => {
  await client.query(
    `INSERT INTO "Notification" ("userId", type, title, body, data)
     VALUES ($1, $2, $3, $4, $5)`,
    [n.userId, n.type, n.title, n.body, JSON.stringify(n.data ?? {})],
  );

  await queueEmailCopy(client, n.userId, n.title, n.body);
};

// A plain Google Maps search link: no API key needed. It searches for the
// clinic by name and address, so it can be imprecise for a vague address.
export const buildMapsUrl = (
  clinicName: string,
  address: string,
  city: string,
): string => {
  const query = [clinicName, address, city].filter(Boolean).join(", ");
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
};

// date arrives as "YYYY-MM-DD" (see the DATE type parser in config/db.ts).
const formatDate = (dateStr: string): string => {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
};

const formatTime = (t: string): string => String(t).slice(0, 5);

const formatRupees = (paise: number): string => `₹${(paise / 100).toFixed(2)}`;

// Builds and stores the patient's booking confirmation. Call it inside the
// transaction that confirms the booking.
export const createBookingConfirmedNotification = async (
  client: PoolClient,
  bookingId: string,
): Promise<void> => {
  const res = await client.query(
    `SELECT b.id, b."patientId", b.date, b."startTime", b."endTime",
            d.name AS "doctorName", t.name AS "clinicName", t.address, t.city
     FROM "Booking" b
     JOIN "Doctor" d ON d.id = b."doctorId"
     JOIN "Tenant" t ON t.id = b."tenantId"
     WHERE b.id = $1`,
    [bookingId],
  );
  const b = res.rows[0];
  if (!b) return;

  const mapsUrl = buildMapsUrl(b.clinicName, b.address, b.city);
  const dateText = formatDate(b.date);
  const startTime = formatTime(b.startTime);
  const endTime = formatTime(b.endTime);

  await createNotification(client, {
    userId: b.patientId,
    type: "BOOKING_CONFIRMED",
    title: "Booking confirmed",
    body:
      `Your appointment with ${b.doctorName} at ${b.clinicName} is confirmed for ${dateText}, ` +
      `${startTime} to ${endTime}. Address: ${b.address}, ${b.city}. Directions: ${mapsUrl}`,
    data: {
      bookingId: b.id,
      doctorName: b.doctorName,
      clinicName: b.clinicName,
      address: b.address,
      city: b.city,
      date: b.date,
      startTime,
      endTime,
      mapsUrl,
    },
  });
};

// Asks the patient to review a completed visit. At most one per booking:
// if the outcome is flipped away and back, a second request isn't sent.
export const createReviewRequestNotification = async (
  client: PoolClient,
  bookingId: string,
): Promise<void> => {
  const res = await client.query(
    `SELECT b.id, b."patientId", b."doctorId", b.date,
            d.name AS "doctorName", t.name AS "clinicName"
     FROM "Booking" b
     JOIN "Doctor" d ON d.id = b."doctorId"
     JOIN "Tenant" t ON t.id = b."tenantId"
     WHERE b.id = $1`,
    [bookingId],
  );
  const b = res.rows[0];
  if (!b) return;

  const existing = await client.query(
    `SELECT 1 FROM "Notification"
     WHERE "userId" = $1 AND type = 'REVIEW_REQUEST' AND data->>'bookingId' = $2
     LIMIT 1`,
    [b.patientId, bookingId],
  );
  if (existing.rows.length > 0) return;

  await createNotification(client, {
    userId: b.patientId,
    type: "REVIEW_REQUEST",
    title: "How was your visit?",
    body:
      `Thanks for visiting ${b.doctorName} at ${b.clinicName} on ${formatDate(b.date)}. ` +
      `You can now leave a review for the doctor and for the clinic.`,
    data: {
      bookingId: b.id,
      doctorId: b.doctorId,
      doctorName: b.doctorName,
      clinicName: b.clinicName,
      date: b.date,
    },
  });
};

const getBookingDetails = async (client: PoolClient, bookingId: string) => {
  const res = await client.query(
    `SELECT b.id, b."patientId", b."doctorId", b.date, b."startTime", b."endTime",
            d.name AS "doctorName", t.name AS "clinicName", t."contactInfo", t.address, t.city
     FROM "Booking" b
     JOIN "Doctor" d ON d.id = b."doctorId"
     JOIN "Tenant" t ON t.id = b."tenantId"
     WHERE b.id = $1`,
    [bookingId],
  );
  return res.rows[0];
};

// Tells a patient their doctor can't make it. Sent when an admin marks the
// doctor unavailable on a date the patient has a confirmed appointment.
export const createDoctorUnavailableNotification = async (
  client: PoolClient,
  bookingId: string,
): Promise<void> => {
  const b = await getBookingDetails(client, bookingId);
  if (!b) return;

  const startTime = formatTime(b.startTime);

  await createNotification(client, {
    userId: b.patientId,
    type: "DOCTOR_UNAVAILABLE",
    title: "Your appointment needs to be rescheduled",
    body:
      `${b.doctorName} will not be available at ${b.clinicName} on ${formatDate(b.date)}, so your ` +
      `${startTime} appointment needs to be rescheduled. The clinic will contact you to arrange a new time. ` +
      `You can also reach them on ${b.contactInfo}.`,
    data: {
      bookingId: b.id,
      doctorId: b.doctorId,
      doctorName: b.doctorName,
      clinicName: b.clinicName,
      clinicContact: b.contactInfo,
      date: b.date,
      startTime,
    },
  });
};

// Sent when the admin reopens a day they had marked unavailable, so patients
// who were told to expect a reschedule know their appointment stands.
export const createAppointmentRestoredNotification = async (
  client: PoolClient,
  bookingId: string,
): Promise<void> => {
  const b = await getBookingDetails(client, bookingId);
  if (!b) return;

  const startTime = formatTime(b.startTime);

  await createNotification(client, {
    userId: b.patientId,
    type: "APPOINTMENT_RESTORED",
    title: "Your appointment is back on",
    body:
      `Good news: ${b.doctorName} is available again, so your appointment at ${b.clinicName} on ` +
      `${formatDate(b.date)} at ${startTime} is going ahead as booked.`,
    data: {
      bookingId: b.id,
      doctorId: b.doctorId,
      doctorName: b.doctorName,
      clinicName: b.clinicName,
      date: b.date,
      startTime,
    },
  });
};

// Tells the patient their appointment has been moved. Call it AFTER the
// booking row has been updated, so the new details are read back from it.
export const createBookingRescheduledNotification = async (
  client: PoolClient,
  bookingId: string,
  previous: { date: string; startTime: string },
): Promise<void> => {
  const b = await getBookingDetails(client, bookingId);
  if (!b) return;

  const mapsUrl = buildMapsUrl(b.clinicName, b.address, b.city);
  const startTime = formatTime(b.startTime);
  const endTime = formatTime(b.endTime);
  const previousStart = formatTime(previous.startTime);

  await createNotification(client, {
    userId: b.patientId,
    type: "BOOKING_RESCHEDULED",
    title: "Your appointment has been rescheduled",
    body:
      `Your appointment at ${b.clinicName} has been moved to ${formatDate(b.date)}, ${startTime} to ${endTime}, ` +
      `with ${b.doctorName}. It was previously on ${formatDate(previous.date)} at ${previousStart}. ` +
      `Address: ${b.address}, ${b.city}. Directions: ${mapsUrl}`,
    data: {
      bookingId: b.id,
      doctorId: b.doctorId,
      doctorName: b.doctorName,
      clinicName: b.clinicName,
      date: b.date,
      startTime,
      endTime,
      previousDate: previous.date,
      previousStartTime: previousStart,
      mapsUrl,
    },
  });
};

// Tells the patient their appointment was cancelled and that a full refund
// has been started. It says "being processed", not "completed": the refund
// itself runs just after this is saved.
export const createBookingCancelledNotification = async (
  client: PoolClient,
  bookingId: string,
  amountPaise: number,
): Promise<void> => {
  const b = await getBookingDetails(client, bookingId);
  if (!b) return;

  const startTime = formatTime(b.startTime);

  await createNotification(client, {
    userId: b.patientId,
    type: "BOOKING_CANCELLED",
    title: "Your appointment has been cancelled",
    body:
      `Your appointment with ${b.doctorName} at ${b.clinicName} on ${formatDate(b.date)} at ${startTime} ` +
      `has been cancelled because the doctor could not attend. A full refund of ${formatRupees(amountPaise)} ` +
      `is being processed to your original payment method. You can reach the clinic on ${b.contactInfo}.`,
    data: {
      bookingId: b.id,
      doctorId: b.doctorId,
      doctorName: b.doctorName,
      clinicName: b.clinicName,
      clinicContact: b.contactInfo,
      date: b.date,
      startTime,
      refundAmountPaise: amountPaise,
    },
  });
};
