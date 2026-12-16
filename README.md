# Clinic Appointment Booking — Multi-Tenant SaaS Backend

A TypeScript/Express backend for a clinic appointment-booking platform. Clinics register as tenants, maintain doctors and weekly availability, and subscribe to appear in public search. Patients discover clinics and doctors, reserve appointment slots, pay online through Razorpay, and manage their bookings. Clinic administrators and staff handle visits and doctor unavailability; patients can review completed visits.

> **Repository scope:** This repository contains the backend only. The uploaded source snapshot contains 72 files (67 under `src/`) and does not include a frontend, database schema/migration files, seed data, or automated test files. Database objects and constraints described below are inferred from SQL used by the application and must be supplied by a separate database setup/migration before the backend can run.

## Contents

- [Feature overview](#feature-overview)
- [Technology stack](#technology-stack)
- [Architecture and project structure](#architecture-and-project-structure)
- [Roles and access model](#roles-and-access-model)
- [Core workflows and business rules](#core-workflows-and-business-rules)
- [Database requirements](#database-requirements)
- [API reference](#api-reference)
- [Validation rules](#validation-rules)
- [Environment configuration](#environment-configuration)
- [Local setup](#local-setup)
- [Running and building](#running-and-building)
- [Payments and webhook setup](#payments-and-webhook-setup)
- [Real-time updates, caching, and rate limiting](#real-time-updates-caching-and-rate-limiting)
- [Testing and verification](#testing-and-verification)
- [Deployment considerations](#deployment-considerations)
- [Known limitations and recommended hardening](#known-limitations-and-recommended-hardening)

## Feature overview

### Accounts and authentication

- Separate registration flows for patients and clinic tenants.
- Email OTP verification before a newly registered user can log in.
- Password hashing with `bcryptjs`.
- JWT session stored in an `httpOnly` cookie named `auth_token`; the API is cookie-authenticated rather than bearer-token authenticated.
- Current-session logout and all-device logout.
- Password recovery with a one-time, hashed reset code, expiry, attempt limit, cooldown, and lockout.
- Per-email login-failure tracking and lockout.
- Database-backed account activity and token-version checks on authenticated requests.
- Clinic staff accounts created by the clinic administrator. Staff set their password through the forgot-password flow.

### Clinic and doctor management

- Clinic profile management, including clinic name, city, address, and contact phone.
- Doctor creation, listing, updating, specialization, slot duration, and appointment fee.
- Weekly availability templates and date-specific unavailable overrides.
- Public clinic search, clinic detail, doctor search, clinic doctor lists, and specialization counts.
- Public results include only clinics with an active subscription whose expiry is in the future (or whose expiry is `NULL` while status is `ACTIVE`).
- Up to eight clinic photos, uploaded to Cloudinary when configured.

### Booking and payments

- Patients can reserve a listed doctor's available slot and receive a Razorpay order.
- A configurable payment hold is applied to a pending slot; the default is 10 minutes.
- PostgreSQL row locking and a database uniqueness constraint on doctor/date/start-time are relied on to prevent two bookings for the same slot.
- A separate `BookingPayment` record is maintained for each Razorpay order, including orders associated with a slot later reclaimed by another patient.
- Booking confirmation is idempotent across the browser verification endpoint and Razorpay's `payment.captured` webhook.
- If payment arrives after the slot has been reassigned, or after the doctor has been marked unavailable for that date, the payment is moved to a refund-pending state and the backend attempts a full Razorpay refund.
- Clinic subscription payments renew the tenant's subscription for a configurable number of days.

### Clinic operations

- Clinic dashboard endpoint for confirmed appointments from today onward, with doctor/date/visit/reschedule filters and pagination.
- Clinic staff and administrators can mark a visit `COMPLETED` or `NO_SHOW` once the appointment has started.
- A staff member can record an outcome once; only a clinic administrator can change an existing outcome, and it cannot be changed after a review exists.
- If a doctor is unavailable on a date, confirmed future visits are flagged for rescheduling and patients are notified.
- Clinic administrators can move flagged bookings to another available slot, including another doctor at the same clinic if the fee matches the amount already paid.
- Clinic administrators can cancel flagged bookings and initiate a full refund.

### Reviews, notifications, receipts, and live updates

- Patients can submit one clinic review and one doctor review per completed booking; they can later edit their own reviews.
- Clinic administrators can post one response to a review.
- Public review results do not include the reviewer's identity or booking ID.
- In-app notification inbox, unread count, mark-read actions, and per-user email notification preference.
- Optional notification email copies sent through a PostgreSQL-backed outbox and Resend.
- Subscription reminders are created when a clinic administrator loads their inbox or unread count; they are not generated by a clock-based scheduler.
- Server-Sent Events (SSE) for doctor availability and a user's notification badge.
- PDF payment receipts for clinic subscription payments and patient booking payments. The generated document is a payment receipt, not a GST tax invoice.

## Technology stack

| Area | Implementation in this repository |
|---|---|
| Runtime | Node.js (the repository does not declare an `engines` range) |
| Language | TypeScript, strict mode enabled |
| HTTP framework | Express 5 |
| Database | PostgreSQL through `pg` and a connection pool |
| Request validation | Zod 4 schemas |
| Authentication | `jsonwebtoken`, `bcryptjs`, `cookie-parser`, `httpOnly` cookies |
| Security headers / CORS | Helmet and `cors` |
| Rate limiting | `express-rate-limit` plus a custom Redis-capable limiter |
| Payment gateway | Razorpay |
| Email | Resend |
| Image storage | Cloudinary (optional configuration) |
| Cache | In-process memory cache for selected public search endpoints |
| Distributed coordination | Redis through `ioredis`, optional |
| Live updates | Server-Sent Events; optional Redis Pub/Sub fan-out |
| PDF generation | PDFKit |
| Build tooling | TypeScript compiler and `tsc-alias`; `tsx` for development |

**Dependency note:** `@supabase/supabase-js` appears in `package.json` and `package-lock.json`, but no source file imports or uses it in this snapshot. The database access implemented by the application is through `pg` and `DATABASE_URL`; no Supabase client integration is present in the inspected source.

## Architecture and project structure

The application is a modular monolith: one Express process mounts domain routers, controllers handle HTTP concerns, Zod schemas validate inputs, and services encapsulate reusable business logic.

```text
src/
├── config/
│   ├── cloudinary.ts          # Optional Cloudinary configuration
│   ├── db.ts                  # PostgreSQL pool and DATE type parser
│   ├── env.ts                 # dotenv loading and Zod environment validation
│   ├── razorpay.ts            # Razorpay SDK client
│   ├── redis.ts               # Optional Redis connection and status
│   └── resend.ts              # Resend SDK client
├── constants/
│   └── specializations.ts     # Supported doctor specialization values
├── controllers/              # HTTP handlers and database orchestration
├── dev/
│   ├── dev.route.ts           # Development payment/booking test pages
│   └── live.route.ts          # Development SSE test page
├── middlewares/
│   ├── auth.middleware.ts     # Cookie/JWT, active-account, role checks
│   ├── cache.middleware.ts    # Small in-memory GET response cache
│   ├── error.middleware.ts    # Async wrapper and JSON error responses
│   ├── rateLimit.middleware.ts# Redis-backed limiter with memory fallback
│   ├── subscription.middleware.ts
│   └── upload.middleware.ts   # Multer memory upload limits
├── routes/                    # Express routers, mounted under /api
├── schemas/                   # Zod body, params, and query schemas
├── services/                  # Availability, booking, payment, email, etc.
└── server.ts                  # Express app, middleware, routers, startup
```

### Request lifecycle

1. `src/server.ts` loads the validated environment configuration and creates the Express app.
2. Development-only HTML tools are mounted when `NODE_ENV` is not `production`.
3. Helmet, CORS, cookie parsing, and JSON parsing are applied. The Razorpay webhook is registered with `express.raw()` **before** the JSON parser so its signature can be checked against the exact request bytes.
4. Domain routers are mounted under `/api`.
5. Zod validation errors, application errors, malformed JSON, oversized JSON bodies, and PostgreSQL unique-constraint errors are converted to JSON responses by the final error middleware.
6. On startup, the server starts local realtime fan-out (when configured) and the optional email outbox worker.

### Date and time handling

PostgreSQL `DATE` values are configured to return as plain `YYYY-MM-DD` strings by a custom `pg` type parser. This avoids a date-only value being converted to a JavaScript `Date` and shifting across a timezone boundary during JSON serialization. Availability and appointment comparisons otherwise use the Node process's **local timezone**. The code does not set `TZ` or store a clinic-specific timezone, so deployment timezone must be configured deliberately. Receipt timestamps explicitly render in `Asia/Kolkata`.

## Roles and access model

| Role | Typical account creation | Main capabilities |
|---|---|---|
| `PATIENT` | `POST /api/auth/register-patient` | Search clinics/doctors, view availability, reserve and pay for appointments, see own bookings/receipts/notifications, manage own profile, create and edit own reviews |
| `CLINIC_ADMIN` | `POST /api/auth/register-clinic` | Manage own clinic, doctors and schedules, subscription billing, staff, clinic bookings, visit outcomes, doctor overrides, rescheduling/refunds, respond to reviews, manage clinic photos |
| `CLINIC_STAFF` | Created by a clinic administrator | View bookings for their own clinic and record visit outcomes; no doctor, billing, staff, profile, or rescheduling administration |

### Authorization principles

- The JWT contains `userId`, `role`, `tenantId`, and `tokenVersion`.
- `authenticateJWT` reads the `auth_token` cookie, verifies the JWT, then queries PostgreSQL for the user's current `tokenVersion` and `isActive` state on every authenticated request.
- Bumping `tokenVersion` revokes cookies issued with an older version. The application does this for all-device logout, password reset, and staff deactivation.
- `requireRole` checks the role embedded in the verified token.
- Clinic operations use the `tenantId` from the authenticated token rather than trusting a tenant ID supplied by the client. Mutating doctor, booking, staff, and photo queries are scoped to that tenant.
- `requireActiveSubscription` reads the tenant's subscription state from PostgreSQL rather than relying on a JWT claim.
- A lapsed clinic is intentionally still allowed to view existing bookings, record visit outcomes, manage staff access, view billing records, manage clinic photos/profile, and resolve already-paid appointments through rescheduling/refunds. Subscription-gated features are listed below.

### Subscription-gated routes

The active-subscription middleware is applied to:

- Creating, listing, updating doctors and setting weekly availability.
- Creating clinic staff accounts.
- Responding to reviews.
- The temporary `GET /api/clinics/me/gate-check` route.

Doctor unavailable overrides can be added/removed without an active subscription. Existing-booking operations are also deliberately outside the gate so patients who have already paid can still be helped.

## Core workflows and business rules

### 1. Registration, verification, and sessions

**Patient registration** inserts a `PATIENT` user with a bcrypt password hash and a hashed OTP. **Clinic registration** creates a `Tenant` and a `CLINIC_ADMIN` user in one PostgreSQL transaction. The new clinic subscription starts as `INACTIVE`.

The OTP expires after `OTP_EXPIRY_MINUTES` (default 10) and has a configurable incorrect-attempt limit. Resending is subject to `OTP_RESEND_COOLDOWN_SECONDS` (default 60). The OTP is hashed before it is stored, but the current generator uses `Math.random()`; see the security findings in [Known limitations and recommended hardening](#known-limitations-and-recommended-hardening).

After successful verification, the backend sets the auth cookie. The `/api/auth/me` endpoint returns the currently authenticated user's basic profile and sends `Cache-Control: no-store`.

**Logout behavior:**

- `POST /api/auth/logout` clears the cookie for this browser/device.
- `POST /api/auth/logout-all` increments `tokenVersion` in the database and clears the current cookie, invalidating all previously issued tokens for that user.

### 2. Clinic subscription lifecycle

The default subscription charge is `99,900` paise (₹999) and the default subscription period is 30 days. Both are configurable. The subscription flow is:

1. Clinic administrator requests an order from `POST /api/payments/subscription/order`.
2. The backend creates a Razorpay order and inserts a `Payment` row with purpose `SUBSCRIPTION` and status expected to be `CREATED`.
3. The browser completes Razorpay Checkout and posts the returned order/payment/signature values to `/api/payments/subscription/verify`.
4. The API verifies the Razorpay checkout signature and activates the subscription.
5. Razorpay can also call `/api/payments/webhook` for `payment.captured`; the webhook verifies the HMAC against the raw request body and uses the captured amount when activating a subscription.

Renewals extend from the existing expiry time if it is still in the future; otherwise they extend from the current time. `subscriptionStatus` may remain `ACTIVE` after the expiry timestamp has passed; search and access checks also compare the expiry timestamp, so an expired tenant is treated as inactive even if the stored status has not been changed by a scheduled job.

A tenant with `subscriptionStatus = ACTIVE` and a `NULL` expiry is treated as active. This accommodates manually activated/test records.

### 3. Doctor availability

Each doctor has a slot duration of 15, 20, or 30 minutes. Weekly templates are stored by JavaScript weekday numbering (`0 = Sunday` through `6 = Saturday`) and contain start/end times in 24-hour `HH:MM` form.

The availability service:

- Builds the current Monday-to-Sunday week and removes dates before today.
- Splits each configured range into complete slot-duration chunks. A final partial chunk is dropped.
- Removes slots earlier than the current local time for today.
- Returns no slots for a date with an unavailable override.
- Does not pre-generate or store individual availability slots.

The public availability endpoint also removes slots occupied by confirmed bookings and pending payment holds that have not expired. The booking reservation transaction remains the final authority on slot contention.

**Current validation gap:** individual weekly ranges are validated, but the schema does not check for overlapping ranges on the same weekday. Overlaps can therefore produce duplicate slot strings in the availability response. See the audit report.

### 4. Booking reservation and payment

The patient sends `doctorId`, `date` (`YYYY-MM-DD`), and `startTime` (`HH:MM`) to `POST /api/bookings`.

The backend:

1. Loads an active doctor belonging to a clinic whose subscription is active and unexpired.
2. Recomputes the doctor's current weekly slots and date overrides and rejects a requested time not in the computed list.
3. Calls `reserveBooking`, which starts a PostgreSQL transaction and locks an existing `(doctorId, date, startTime)` row when present.
4. Creates a `PENDING_PAYMENT` booking row or reclaims a cancelled/expired pending row in place. A database unique constraint is relied on to resolve two simultaneous first-time inserts.
5. Creates a Razorpay order and stores its order ID on the pending booking, plus a permanent `BookingPayment` row.
6. Returns the order details and hold-expiry timestamp to the patient.

A pending hold defaults to 10 minutes. The hold becomes eligible for reclamation after expiry; it is not automatically deleted. A late payment can still be confirmed if the booking row still belongs to that exact order and the doctor/date has not been overridden. If the row has already been reclaimed, the payment is not applied to the new occupant's booking and a refund is attempted.

The `BookingPayment` ledger is important because the `Booking` row may be reused for a later patient after an expired/cancelled hold. Payment ownership is checked against `BookingPayment`, not only the mutable booking row.

### 5. Doctor unavailability, rescheduling, and refund

When an administrator adds a date override:

- The override is created in a transaction.
- Booking rows for that doctor/date are locked.
- Confirmed bookings that have not started and have no visit outcome are marked `needsReschedule = TRUE`.
- The affected booking IDs, appointment times, patient names, and patient phone numbers are returned to the administrator.
- Patient notifications are written in the same transaction behind a savepoint; notification failure does not undo the override/flags.
- Realtime events are published after commit.

Only flagged confirmed bookings can be rescheduled or cancelled through this workflow. A reschedule keeps the same booking and payment record, writes a `BookingReschedule` history row, and updates the payment's doctor/date/time metadata. A move to a different doctor is allowed only when that doctor belongs to the same clinic, is active, and charges the same fee as the amount already paid. A cancelled flagged booking is marked `CANCELLED`, its payment becomes `REFUND_PENDING`, and the refund is attempted through Razorpay. If the refund call fails, the API returns the booking as cancelled with refund state `PENDING`; repeating the cancellation request retries the refund.

Removing the override clears `needsReschedule` on confirmed bookings for that doctor/date and creates appointment-restored notifications.

### 6. Visit outcomes and reviews

Clinic staff and administrators can record a confirmed booking as `COMPLETED` or `NO_SHOW` only after its appointment start time. A staff member cannot overwrite an existing outcome. A clinic administrator may change an outcome only if no review exists for the booking.

A patient can review a booking only after the clinic marks it `COMPLETED`. Each booking can have one `CLINIC` review and one `DOCTOR` review. Review creation and recalculation of the clinic/doctor average rating occur inside a transaction. Public review responses omit the patient ID and booking ID.

### 7. Notifications and email delivery

Notifications are stored in the `Notification` table and scoped to the logged-in user. Supported application notification types include booking confirmation, review request, doctor unavailable, appointment restored, booking rescheduled, and booking cancelled. Subscription reminders are inserted by the subscription reminder service.

If `EMAIL_MIRROR_NOTIFICATIONS=true`, and the user has `emailNotifications=true` and is active, notification emails are inserted into `EmailOutbox` in the same transaction as the notification. The worker claims due rows using `FOR UPDATE SKIP LOCKED`, sends via Resend, retries temporary failures with backoff, and marks terminal failures. The worker is started by the server only when the mirror feature is enabled.

OTP and password-reset emails are separate from notification email preferences. Failures sending an OTP email are logged and do not throw back through registration/verification; users can request another code.

Subscription reminders are **lazy/on-demand**: the inbox list and unread-count endpoints call `ensureSubscriptionReminders` for a clinic administrator. There is no cron or dedicated background schedule that creates the reminder exactly when a threshold is crossed.

### 8. Clinic photos

Photo upload routes are clinic-admin-only and do not require an active subscription. The upload middleware uses Multer memory storage, accepts one file in the `photo` field, and caps it at 5 MB. The backend checks the file's binary signature and accepts JPEG, PNG, or WebP. Cloudinary stores the image under a tenant-specific folder and applies a maximum 1600×1600 transformation. A clinic can have at most eight photos. Cloudinary settings are optional; the server starts without them, but upload/delete requests return `503` until all three Cloudinary values are set.

### 9. PDF payment receipts

- Clinic administrators can list/download their own paid subscription receipts.
- Patients can list/download their own booking payment receipts, including receipts marked paid, refund pending, or refunded.
- Receipt queries are scoped to the authenticated tenant or patient.
- Receipt numbers are derived from the first eight characters of the payment record ID; they are non-sequential identifiers, not a formal tax-invoice number series.
- The document explicitly states that it is a payment receipt and not a GST tax invoice.
- PDFKit's built-in fonts do not support the rupee sign or many non-Latin scripts; amounts are rendered as e.g. `INR 300.00`.

## Database requirements

The application uses PostgreSQL directly through `pg`. There is no ORM, schema file, migration directory, Prisma schema, or seed file in the uploaded repository. The relations below are identified from the SQL statements in the source; **their actual DDL is not included in this repository snapshot**.

| Relation | Usage in application |
|---|---|
| `Tenant` | Clinic identity, contact details, subscription state/expiry, aggregate rating |
| `User` | Patient, clinic admin, and clinic staff accounts; password/OTP/session version and notification preferences |
| `LoginAttempt` | Per-email failed-login counter and lockout timestamp |
| `Doctor` | Clinic doctor, specialization, slot length, fee, active flag, aggregate rating |
| `DoctorWeeklyAvailability` | Recurring weekday time ranges |
| `DoctorDateOverride` | Date-specific availability override/unavailability reason |
| `Booking` | Current appointment slot, patient, payment/visit/reschedule state |
| `BookingPayment` | Payment ledger keyed by Razorpay order; preserves historical payer and slot metadata after booking-row reuse |
| `Payment` | Clinic subscription payments |
| `BookingReschedule` | Reschedule history, old/new doctor and slot, actor |
| `Review` | Clinic and doctor reviews and clinic response |
| `Notification` | Per-user in-app notification inbox and optional deduplication key |
| `EmailOutbox` | Queued/retried notification email delivery |
| `ClinicPhoto` | Cloudinary photo URL/public ID and display position |

### Database constraints the implementation relies on

Because the DDL is not present, treat this as a list of application assumptions to check against your actual database migration:

- `User.email` must be unique; registration relies on a uniqueness violation to reject duplicates.
- `LoginAttempt.email` must be unique for the `INSERT ... ON CONFLICT (email)` login lockout upsert.
- `Booking` must enforce uniqueness for `(doctorId, date, startTime)`. The booking reservation flow explicitly relies on the unique constraint to select a winner when two first-time inserts race.
- `Payment.razorpayOrderId` and `BookingPayment.razorpayOrderId` must uniquely identify their corresponding gateway orders.
- `DoctorDateOverride` should enforce one row per `(doctorId, date)`; duplicate creation is mapped to HTTP `409`.
- `Review` should enforce one review per `(bookingId, target)`; the controller maps a unique violation to an already-reviewed response.
- Subscription reminder deduplication relies on a partial unique index on `Notification("userId", "dedupeKey")` where `dedupeKey IS NOT NULL`.
- Foreign keys should preserve tenant/user/doctor/booking/payment relationships and cascade behavior should be chosen intentionally; no cascade policy can be confirmed from this source archive.

Do not assume these constraints are already installed merely because the application code expects them. Before deployment, compare your actual database schema against the SQL statements and the uniqueness assumptions above. The code also expects PostgreSQL columns with the quoted camelCase names shown in its SQL (for example, `"tenantId"`, `"subscriptionExpiresAt"`, and `"tokenVersion"`).

## API reference

All application API routes are mounted under `/api`. Authenticated routes use the `auth_token` cookie set by login or OTP verification. The table describes the access middleware present in the route definitions; subscription requirements are called out separately.

### Health and development tools

| Method | Path | Access | Description |
|---|---|---|---|
| `GET` | `/health` | Public | Returns API process status and Redis connection status. It does not run a PostgreSQL or third-party dependency health check. |
| `GET` | `/dev/pay-test` | Non-production only | Simple browser page for testing clinic subscription checkout. |
| `GET` | `/dev/book-test` | Non-production only | Simple browser page for booking checkout. |
| `GET` | `/dev/live-test` | Non-production only | Simple browser page for the SSE streams. |

### Authentication — `/api/auth`

| Method | Path | Access | Request / behavior |
|---|---|---|---|
| `POST` | `/register-patient` | Public | `{ "name", "email", "password", "phone?" }`; creates patient and sends verification OTP. |
| `POST` | `/register-clinic` | Public | `{ "clinicName", "city", "address", "contactInfo", "adminName", "email", "password" }`; creates tenant and admin in a transaction. |
| `POST` | `/verify-otp` | Public | `{ "email", "otp" }`; verifies account and sets auth cookie. |
| `POST` | `/resend-otp` | Public | `{ "email" }`; subject to resend cooldown. |
| `POST` | `/login` | Public | `{ "email", "password" }`; sets auth cookie after successful authentication. |
| `POST` | `/logout` | Public | Clears the current browser's auth cookie. |
| `POST` | `/logout-all` | Authenticated | Increments token version and revokes all issued sessions for the user. |
| `POST` | `/forgot-password` | Public | `{ "email" }`; returns the same general response whether an account is found or not. |
| `POST` | `/reset-password` | Public | `{ "email", "otp", "newPassword" }`; consumes the reset code and revokes existing sessions. |
| `GET` | `/me` | Authenticated | Returns the current user's basic identity and role. |

`/register-patient`, `/register-clinic`, and `/login` share an IP-based auth limiter. OTP-related operations share an IP-based limiter. Login also has a database-backed per-email failure counter/lockout.

### Clinics — `/api/clinics`

| Method | Path | Access | Description / request |
|---|---|---|---|
| `GET` | `/search` | Public | Search active, unexpired clinics. `city` is required; optional `q`, `specialization`, `minRating`, `sort`, `page`, `limit`. |
| `GET` | `/:id` | Public | Public clinic detail; inactive/expired clinics are returned as not found. |
| `GET` | `/:clinicId/doctors` | Public | Active doctors for a clinic with an active, unexpired subscription. |
| `GET` | `/:id/reviews` | Public | Paginated clinic reviews. |
| `GET` | `/me` | Clinic admin | Own clinic profile and photos. |
| `PUT` | `/me` | Clinic admin | Update clinic name, city, address, and/or contact phone. Subscription fields are not editable. |
| `GET` | `/me/photos` | Clinic admin | List own photo records. |
| `POST` | `/me/photos` | Clinic admin | Multipart form data with one image in field `photo`; maximum 5 MB. Requires Cloudinary configuration. |
| `DELETE` | `/me/photos/:id` | Clinic admin | Delete one of this clinic's photos from Cloudinary and PostgreSQL. |
| `GET` | `/me/bookings` | Clinic admin or staff | List confirmed bookings from today onward. Query: `doctorId`, `from`, `to`, `visitStatus`, `needsReschedule`, `page`, `limit`. |
| `PATCH` | `/me/bookings/:id/visit` | Clinic admin or staff | `{ "outcome": "COMPLETED" }` or `{ "outcome": "NO_SHOW" }`. |
| `GET` | `/me/bookings/:id/reschedule-options` | Clinic admin | Required query `date=YYYY-MM-DD`; optional `doctorId`. Returns free future slots. |
| `POST` | `/me/bookings/:id/reschedule` | Clinic admin | `{ "doctorId?", "date", "startTime" }`; only for flagged bookings. |
| `POST` | `/me/bookings/:id/cancel` | Clinic admin | Cancels a flagged confirmed booking and attempts a full refund. |
| `POST` | `/me/staff` | Clinic admin + active subscription | `{ "name", "email", "phone?" }`; creates staff account. |
| `GET` | `/me/staff` | Clinic admin | Lists staff belonging to this clinic. |
| `PATCH` | `/me/staff/:id` | Clinic admin | Update `name`, `phone`, and/or `isActive`. Setting `isActive=false` revokes current staff sessions. |
| `GET` | `/me/gate-check` | Clinic admin + active subscription | Temporary subscription-gate verification endpoint; remove before a public production release. |

### Doctors — `/api/doctors`

| Method | Path | Access | Description / request |
|---|---|---|---|
| `GET` | `/search` | Public | Search active doctors in a required `city`. Optional `specialization`, `q`, `maxFeeInr`, `minRating`, `sort`, `page`, `limit`. |
| `GET` | `/specializations` | Public | Lists the supported specialization values and active doctor counts; optional `city`. |
| `POST` | `/` | Clinic admin + active subscription | Create doctor: `name`, `specialization`, `slotDurationMinutes`, `appointmentFeePaise`. |
| `GET` | `/me` | Clinic admin + active subscription | List doctors for the current clinic. |
| `PUT` | `/:id` | Clinic admin + active subscription | Update doctor name, specialization, slot duration, fee, or active state. |
| `PUT` | `/:id/availability` | Clinic admin + active subscription | Replace all weekly ranges with `{ "ranges": [{ "dayOfWeek", "startTime", "endTime" }] }`. |
| `POST` | `/:id/overrides` | Clinic admin | `{ "date": "YYYY-MM-DD", "reason?": "..." }`; marks doctor unavailable for a date and flags affected appointments. |
| `DELETE` | `/:id/overrides/:overrideId` | Clinic admin | Remove a date override and restore flagged appointments for that date. |
| `GET` | `/:id/availability` | Public | Current visible week of slots, minus confirmed and live pending holds. |
| `GET` | `/:id/availability/stream` | Public | SSE stream named `availability` for this doctor's availability changes. |
| `GET` | `/:id/reviews` | Public | Paginated reviews for an active doctor at an active clinic. |

### Bookings — `/api/bookings`

| Method | Path | Access | Description / request |
|---|---|---|---|
| `POST` | `/` | Patient | `{ "doctorId", "date": "YYYY-MM-DD", "startTime": "HH:MM" }`; reserves a slot and returns Razorpay order details. |
| `POST` | `/verify` | Patient | `{ "razorpay_order_id", "razorpay_payment_id", "razorpay_signature" }`; verifies checkout signature and confirms or starts a refund path. |
| `GET` | `/me` | Patient | Lists the patient's confirmed bookings and unexpired pending reservations. |
| `GET` | `/receipts` | Patient | Lists up to 100 own booking payment receipts. |
| `GET` | `/receipts/:id/pdf` | Patient | Downloads an own booking payment receipt PDF. |

### Payments — `/api/payments`

| Method | Path | Access | Description / request |
|---|---|---|---|
| `POST` | `/webhook` | Razorpay HMAC signature | Raw-body webhook endpoint mounted directly in `server.ts`; handles `payment.captured`. |
| `GET` | `/subscription` | Clinic admin | Returns subscription status, expiry, state, price, and period. |
| `POST` | `/subscription/order` | Clinic admin | Creates a subscription Razorpay order. |
| `POST` | `/subscription/verify` | Clinic admin | `{ "razorpay_order_id", "razorpay_payment_id", "razorpay_signature" }`; verifies and activates subscription. |
| `GET` | `/subscription/invoices` | Clinic admin | Lists up to 100 paid subscription receipts for the current clinic. |
| `GET` | `/subscription/invoices/:id/pdf` | Clinic admin | Downloads an own subscription payment receipt PDF. |

### Reviews — `/api/reviews`

| Method | Path | Access | Description / request |
|---|---|---|---|
| `POST` | `/` | Patient | `{ "bookingId", "target": "CLINIC" | "DOCTOR", "rating": 1..5, "text?" }`; booking visit must be `COMPLETED`. |
| `PUT` | `/:id` | Patient who owns review | Update `rating` and/or `text`. |
| `GET` | `/me` | Patient | Lists the current patient's own reviews. |
| `POST` | `/:id/respond` | Clinic admin + active subscription | `{ "response" }`; one response per review, scoped to the admin's clinic. |

### Notifications — `/api/notifications`

| Method | Path | Access | Description / request |
|---|---|---|---|
| `GET` | `/` | Any authenticated role | Paginated inbox; optional `unreadOnly=true|false`. |
| `GET` | `/unread-count` | Any authenticated role | Returns unread count; may also create a due subscription reminder for a clinic admin. |
| `POST` | `/read-all` | Any authenticated role | Marks all own notifications read. |
| `PATCH` | `/:id/read` | Any authenticated role | Marks one own notification read. |
| `GET` | `/email-preference` | Any authenticated role | Returns whether notification email copies are enabled for this user. |
| `PUT` | `/email-preference` | Any authenticated role | `{ "enabled": true | false }`; disabling also deletes pending email-outbox rows for that user. |
| `GET` | `/stream` | Any authenticated role | SSE stream named `notification`; sends a small event type/time nudge, while full content remains in the inbox API. |

### Patients — `/api/patients`

| Method | Path | Access | Description / request |
|---|---|---|---|
| `GET` | `/me` | Patient | Returns own name, email, and phone. |
| `PUT` | `/me` | Patient | Update name and/or phone; email is not editable through this route. |

## Validation rules

The source-level Zod schemas currently enforce these important rules:

| Input | Rules |
|---|---|
| Email | Valid email format; normalized to lowercase and trimmed in authentication/staff schemas |
| Password | At least 8 characters, at least one uppercase letter, and at least one number |
| Phone | 7–20 characters drawn from digits, `+`, `-`, spaces, and parentheses |
| OTP | Exactly six digits |
| Doctor specialization | Must match one of the 20 values in `src/constants/specializations.ts` |
| Doctor slot duration | Exactly 15, 20, or 30 minutes |
| Appointment fee | Positive integer in paise (`appointmentFeePaise`) |
| Weekly availability | Weekday 0–6, valid 24-hour `HH:MM`, start before end; at most 20 ranges per update |
| Booking date/time | Date string `YYYY-MM-DD`; start time `HH:MM` |
| Clinic booking list | `visitStatus` is `PENDING`, `COMPLETED`, or `NO_SHOW`; page size up to 100 |
| Search pagination | Most search/review endpoints cap page size at 50 |
| Review | Integer rating from 1 through 5; review text up to 1,000 characters |
| Clinic photos | One file, at most 5 MB; JPEG, PNG, or WebP signatures; max eight stored photos per clinic |

The date schemas primarily validate the `YYYY-MM-DD` shape. The availability helper rejects impossible dates for reschedule-option calculations, but the repository does not provide a shared calendar-date validator for every endpoint.

## Environment configuration

`src/config/env.ts` calls `dotenv.config()` and validates `process.env` at startup. The following values are used by the code in this snapshot.

### Required variables

| Variable | Requirement / purpose |
|---|---|
| `DATABASE_URL` | Required PostgreSQL connection string. |
| `JWT_SECRET` | Required; minimum 10 characters in the current schema. Use a long random secret in deployment. |
| `RESEND_API_KEY` | Required by startup configuration, even when notification email mirroring is disabled. |
| `RAZORPAY_KEY_ID` | Required Razorpay key ID. The key ID is returned to Checkout and is not the secret. |
| `RAZORPAY_KEY_SECRET` | Required Razorpay secret; used for Checkout signature validation. |
| `RAZORPAY_WEBHOOK_SECRET` | Required secret for webhook HMAC validation. |

### Optional variables and defaults

| Variable | Default | Purpose |
|---|---:|---|
| `PORT` | `5000` | HTTP server port. |
| `NODE_ENV` | `development` | `development`, `production`, or `test`; `production` disables the `/dev` pages and enables secure cookies. |
| `CLIENT_ORIGIN` | `http://localhost:5173` | Single allowed frontend origin for credentialed CORS. |
| `JWT_EXPIRES_IN` | `7d` | JWT lifetime and cookie max age. Use a value accepted by `jsonwebtoken`/`ms`, such as `7d`. |
| `EMAIL_FROM` | `Auth <onboarding@resend.dev>` | Resend sender identity. Use a verified sender/domain in production. |
| `EMAIL_MIRROR_NOTIFICATIONS` | `false` | When `true`, queue email copies of in-app notifications for users with email notifications enabled. |
| `OTP_EXPIRY_MINUTES` | `10` | OTP/reset code lifetime. |
| `OTP_MAX_ATTEMPTS` | `5` | Maximum OTP/reset code attempts. |
| `OTP_RESEND_COOLDOWN_SECONDS` | `60` | Minimum wait between OTP/reset email requests. |
| `RESET_LOCKOUT_MINUTES` | `30` | Password reset lockout after too many wrong codes. |
| `LOGIN_MAX_ATTEMPTS` | `5` | Failed password attempts allowed per email before lockout. |
| `LOGIN_LOCKOUT_MINUTES` | `15` | Login lockout duration. |
| `SUBSCRIPTION_AMOUNT_PAISE` | `99900` | Clinic subscription price in paise (₹999 at the default). |
| `SUBSCRIPTION_PERIOD_DAYS` | `30` | Number of days added by a successful subscription payment. |
| `BOOKING_HOLD_MINUTES` | `10` | Payment hold duration on a reserved appointment slot. |
| `PLATFORM_NAME` | `Clinic Booking Platform` | Name displayed in receipts and emails. |
| `PLATFORM_ADDRESS` | unset | Optional platform address displayed on generated receipts. |
| `CLOUDINARY_CLOUD_NAME` | unset | Cloudinary cloud name. |
| `CLOUDINARY_API_KEY` | unset | Cloudinary API key. |
| `CLOUDINARY_API_SECRET` | unset | Cloudinary API secret. |
| `REDIS_URL` | unset | Optional Redis connection URL. Without it, custom rate limits use process memory and live streams stay local to the server. |
| `REALTIME_FANOUT` | `false` | Set `true` with Redis to publish SSE events between server instances. |
| `SEARCH_CACHE_SECONDS` | `30` | In-memory TTL for selected public search responses; `0` disables caching; maximum is 600 seconds. |

Cloudinary is considered configured only when **all three** Cloudinary variables are non-empty. Redis and Cloudinary are optional; the required database, JWT, Resend, and Razorpay values are validated before the server starts.

### Example `.env`

The archive does not contain a `.env.example`; create `.env` locally and populate it with real development credentials. Do not commit `.env`.

```dotenv
PORT=5000
NODE_ENV=development
CLIENT_ORIGIN=http://localhost:5173

DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/DATABASE?sslmode=require
JWT_SECRET=replace-with-a-long-random-secret
JWT_EXPIRES_IN=7d

RESEND_API_KEY=re_xxxxxxxxxxxxxxxxx
EMAIL_FROM="Auth <onboarding@resend.dev>"
EMAIL_MIRROR_NOTIFICATIONS=false

RAZORPAY_KEY_ID=rzp_test_xxxxxxxxx
RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxx
RAZORPAY_WEBHOOK_SECRET=replace-with-your-webhook-secret

SUBSCRIPTION_AMOUNT_PAISE=99900
SUBSCRIPTION_PERIOD_DAYS=30
BOOKING_HOLD_MINUTES=10

# Optional: set all three to enable clinic photo storage.
CLOUDINARY_CLOUD_NAME=
CLOUDINARY_API_KEY=
CLOUDINARY_API_SECRET=

# Optional: Redis for shared custom rate limits and cross-instance SSE fan-out.
REDIS_URL=
REALTIME_FANOUT=false
SEARCH_CACHE_SECONDS=30

PLATFORM_NAME=Clinic Booking Platform
PLATFORM_ADDRESS=
```

## Local setup

### Prerequisites

- Node.js and npm. The project does not declare an `engines` field; use a currently supported Node.js LTS release.
- A PostgreSQL database with the required schema installed.
- Razorpay test-mode credentials.
- A Resend API key (required by environment validation).
- Optional: Cloudinary credentials for clinic photos.
- Optional: Redis for shared custom rate limits and cross-instance SSE fan-out.

### Installation

```bash
git clone https://github.com/tanzeem-source/clinic_appointment_booking_MultiTenant_SaaS_Backend.git
cd clinic_appointment_booking_MultiTenant_SaaS_Backend
npm ci
```

Create `.env` using the variables above. **Before starting the API**, install the database schema required by the source. No schema/migration file is included in this repository snapshot, so a fresh PostgreSQL database cannot be initialized from this archive alone.

## Running and building

```bash
# Development server with automatic restart
npm run dev

# TypeScript check
npm run typecheck

# Compile to dist/ and rewrite path aliases
npm run build

# Run the compiled server (after a successful build)
npm start
```

`npm run dev` executes `tsx watch src/server.ts`. `npm run build` runs `tsc -p tsconfig.json` followed by `tsc-alias -p tsconfig.json`. `npm start` runs `node dist/server.js`.

The package manifest does **not** define a `test` or `lint` script, and the uploaded source snapshot contains no automated test directory/files. Do not assume `npm test` is available. The original README mentioned manual Postman verification, but no Postman collection is included in the ZIP.

## Payments and webhook setup

### Razorpay Checkout

Use Razorpay test credentials during development. The frontend receives `keyId`, order ID, amount, and currency from the API, opens Razorpay Checkout, and posts the returned `razorpay_order_id`, `razorpay_payment_id`, and `razorpay_signature` to the relevant verification endpoint.

The Razorpay key secret and webhook secret must remain server-side. Never put either secret in frontend code or commit them to Git.

### Webhook endpoint

Configure the Razorpay webhook URL as:

```text
https://YOUR_PUBLIC_HOST/api/payments/webhook
```

Subscribe to the `payment.captured` event and set the same webhook secret in `RAZORPAY_WEBHOOK_SECRET`. The handler requires the raw JSON request body; do not put JSON body parsing middleware in front of this route. For local development, expose the server through a secure tunnel and configure the tunnel URL in the Razorpay dashboard.

The webhook:

- Validates `x-razorpay-signature` against the raw request body.
- Routes the order to either the subscription `Payment` ledger or the appointment `BookingPayment` ledger.
- Uses the event's captured amount when activating a subscription or confirming an appointment.
- Returns `200` for valid events it intentionally ignores; throws a server error for retryable refund failures.

**Verification caveat:** the browser-facing verification handlers currently validate the Checkout signature but do not fetch the Razorpay payment object to independently compare its captured amount with the stored order amount. The webhook path does pass and check the event amount. See the audit report and hardening recommendations before relying on this as a production financial control.

### Refund behavior

Booking refunds are full refunds. The refund worker fetches payment state before issuing a refund so it can recognize a refund that succeeded at Razorpay even if a previous database update failed. A refund failure leaves the payment `REFUND_PENDING` with an error message; a later retry can complete it.

### Platform settlement

The inspected implementation uses the configured Razorpay account directly. No Razorpay Route/connected-account onboarding or per-clinic payout transfer code is present in this snapshot. Do not describe clinic payouts as implemented.

## Real-time updates, caching, and rate limiting

### Server-Sent Events

- `GET /api/doctors/:id/availability/stream` is public for visible active doctors. It sends an `availability` event when a doctor schedule, override, or booking changes.
- `GET /api/notifications/stream` requires authentication and sends a `notification` event to the logged-in user. The payload is a nudge/type; clients should fetch the inbox for full content.
- Each connection receives a `ready` event and a heartbeat comment every 25 seconds. The response asks browsers to retry after five seconds if disconnected.
- Each process caps open streams at 500 total and 10 per IP.
- Streams live in process memory. Set `REDIS_URL` and `REALTIME_FANOUT=true` to relay events through Redis Pub/Sub to other app instances. Events published while Redis is down are not replayed.

### Search cache

Selected public GET responses are cached in a per-process `Map`, with a configurable TTL and a maximum of 500 entries. Only whitelisted query parameters form each key. The cache is not Redis-backed and is not shared across multiple server instances.

### Rate limiting

- Authentication and OTP routes use the custom limiter, which uses Redis when available and falls back to process memory.
- Booking and subscription-order attempts use the same custom Redis-capable limiter.
- Search, notification, stream, review, upload, and PDF download routes use `express-rate-limit` defaults with in-memory stores unless separately configured by the hosting environment.
- The application does not configure Express `trust proxy`. Behind a reverse proxy/load balancer, review and configure proxy trust before relying on `req.ip`-based limits or per-IP SSE caps.

## Testing and verification

The code archive does not include automated tests or a test script. Recommended manual checks in Postman/browser should cover at least:

1. Patient and clinic registration, invalid/expired OTP, OTP resend cooldown, login lockout, logout, and all-device logout.
2. Tenant isolation: attempt to access or mutate another clinic's doctor, booking, staff member, photo, review response, or invoice by substituting its ID.
3. Clinic subscription purchase, renewal extension, inactive/expired access, and webhook signature rejection.
4. Doctor weekly schedule, same-day past slots, date overrides, and multiple overlapping ranges.
5. Two patients reserving the same slot concurrently; expired hold reclamation; payment arriving before and after a slot is reclaimed.
6. Doctor override while a payment is being confirmed; reschedule to same-fee and different-fee doctors; cancel and refund retry.
7. Visit outcome transitions, review eligibility, review uniqueness, and admin response behavior.
8. Notification inbox ownership, read state, email preference, outbox retry behavior, and SSE disconnect/reconnect.
9. Cloudinary disabled behavior, MIME spoofing/bad image signatures, file size limit, eight-photo limit, deletion, and receipt PDF ownership.

Available npm scripts are `dev`, `build`, `start`, and `typecheck`. Install dependencies with `npm ci` before running `npm run typecheck` or `npm run build`.

## Deployment considerations

Before a production deployment:

- Supply and version-control a separate database migration/schema process; verify all relations, column types, foreign keys, and uniqueness constraints listed above.
- Set `NODE_ENV=production`, use HTTPS, and set `CLIENT_ORIGIN` to the exact frontend origin. Production auth cookies are marked `Secure`.
- Use strong, randomly generated JWT and Razorpay webhook secrets, and keep all secrets in the hosting platform's secret manager.
- Configure a verified Resend sender/domain before enabling `EMAIL_MIRROR_NOTIFICATIONS` for arbitrary users.
- Configure all Cloudinary values if clinic photo upload is required.
- Configure Redis and `REALTIME_FANOUT=true` only when cross-instance rate limiting/fan-out is needed.
- Configure Express proxy trust to match the deployment topology before relying on client IP-based controls.
- Configure and test the Razorpay webhook over HTTPS.
- Confirm the deployment process timezone matches the intended clinic appointment timezone. The current schedule logic uses the Node process's local timezone; the code does not yet support different clinic timezones.
- Add monitoring for PostgreSQL, Redis, Resend, Cloudinary, Razorpay, outbox failures, and refund failures. `/health` currently reports the process and Redis state only.
- Remove the temporary `/api/clinics/me/gate-check` route and the development OTP console logging before release.
- Run the actual build/typecheck and end-to-end tests in CI after dependencies and database schema are available.
## Author

**Tanzeem Alam** — [GitHub](https://github.com/tanzeem-source) · [LinkedIn](https://linkedin.com/in/tanzeem-fsdev)
