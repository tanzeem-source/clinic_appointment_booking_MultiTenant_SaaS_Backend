import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

// A blank line in .env (CLOUDINARY_API_KEY=) arrives as an empty string; treat
// it the same as not set.
const optionalText = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== "" ? v.trim() : undefined));

const envSchema = z.object({
  PORT: z.coerce.number().default(5000),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  CLIENT_ORIGIN: z.string().default("http://localhost:5173"),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

  JWT_SECRET: z
    .string()
    .min(10, "JWT_SECRET must be set and at least 10 characters"),
  JWT_EXPIRES_IN: z.string().default("7d"),

  RESEND_API_KEY: z.string().min(1, "RESEND_API_KEY is required"),
  EMAIL_FROM: z.string().default("Auth <onboarding@resend.dev>"),

  // Send a copy of every inbox notification by email. Leave this off until a
  // sending domain is verified in Resend: before that, only your own Resend
  // address can receive mail, so every other recipient would fail.
  EMAIL_MIRROR_NOTIFICATIONS: z
    .string()
    .optional()
    .transform((v) => v?.trim().toLowerCase() === "true"),

  OTP_EXPIRY_MINUTES: z.coerce.number().default(10),
  OTP_MAX_ATTEMPTS: z.coerce.number().default(5),
  OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().default(60),

  // How long password reset is blocked for an account after the maximum
  // number of wrong reset codes.
  RESET_LOCKOUT_MINUTES: z.coerce.number().int().positive().default(30),

  // Wrong passwords allowed for one email within LOGIN_LOCKOUT_MINUTES, after
  // which login for that email is blocked for LOGIN_LOCKOUT_MINUTES.
  LOGIN_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  LOGIN_LOCKOUT_MINUTES: z.coerce.number().int().positive().default(15),

  RAZORPAY_KEY_ID: z.string().min(1, "RAZORPAY_KEY_ID is required"),
  RAZORPAY_KEY_SECRET: z.string().min(1, "RAZORPAY_KEY_SECRET is required"),
  RAZORPAY_WEBHOOK_SECRET: z
    .string()
    .min(1, "RAZORPAY_WEBHOOK_SECRET is required"),

  SUBSCRIPTION_AMOUNT_PAISE: z.coerce.number().int().positive().default(99900),
  SUBSCRIPTION_PERIOD_DAYS: z.coerce.number().int().positive().default(30),

  BOOKING_HOLD_MINUTES: z.coerce.number().int().positive().default(10),

  // Shown at the top of every receipt PDF and in every email.
  PLATFORM_NAME: z.string().min(1).default("Clinic Booking Platform"),
  PLATFORM_ADDRESS: z.string().optional(),

  // Clinic photo storage (Cloudinary). Optional: without all three, the server
  // still starts and photo uploads answer 503.
  CLOUDINARY_CLOUD_NAME: optionalText,
  CLOUDINARY_API_KEY: optionalText,
  CLOUDINARY_API_SECRET: optionalText,

  // Redis (Upstash). Optional: without it the server still runs, with rate
  // limits kept in memory and live updates staying on this server.
  REDIS_URL: optionalText,

  // Also pass live-update events through Redis so that other running servers
  // can deliver them. Only useful with more than one server instance.
  REALTIME_FANOUT: z
    .string()
    .optional()
    .transform((v) => v?.trim().toLowerCase() === "true"),

  // How long public search results are kept in memory. 0 turns the cache off.
  SEARCH_CACHE_SECONDS: z.coerce.number().int().min(0).max(600).default(30),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("❌ Invalid environment variables:");
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
