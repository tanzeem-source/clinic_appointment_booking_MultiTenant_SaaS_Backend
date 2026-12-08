import express, { Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { env } from "./config/env";
import { redisStatus } from "./config/redis";
import authRoutes from "./routes/auth.route";
import clinicRoutes from "./routes/clinic.route";
import paymentRoutes from "./routes/payment.route";
import doctorRoutes from "./routes/doctor.route";
import bookingRoutes from "./routes/booking.route";
import reviewRoutes from "./routes/review.route";
import notificationRoutes from "./routes/notification.route";
import patientRoutes from "./routes/patient.route";
import devRoutes from "./dev/dev.route";
import liveDevRoutes from "./dev/live.route";
import { handleWebhook } from "./controllers/payment.controller";
import { startRealtimeFanout } from "./services/realtime.service";
import { startEmailOutbox } from "./services/email-outbox.service";
import { errorHandler, notFoundHandler } from "./middlewares/error.middleware";

const app = express();

// Dev-only test pages. Mounted BEFORE helmet on purpose: helmet's default
// Content-Security-Policy would block Razorpay's checkout script and the
// inline scripts on the test pages.
if (env.NODE_ENV !== "production") {
  app.use("/dev", devRoutes);
  app.use("/dev", liveDevRoutes);
}

app.use(helmet());
app.use(cors({ origin: env.CLIENT_ORIGIN, credentials: true })); // credentials: true is required for the browser to send/accept the auth cookie cross-origin
app.use(cookieParser());

// Razorpay signs the exact bytes it sends, so the webhook needs the raw
// body. This MUST be registered before express.json(), which would parse
// (and thereby alter) it.
app.post(
  "/api/payments/webhook",
  express.raw({ type: "application/json" }),
  handleWebhook,
);

app.use(express.json());

app.get("/health", (req: Request, res: Response) => {
  res.status(200).json({
    status: "OK",
    message: "Backend is up and running!",
    redis: redisStatus(), // 'disabled' | 'connected' | 'connecting' | 'error'
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/clinics", clinicRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/doctors", doctorRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/patients", patientRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

app.listen(env.PORT, () => {
  console.log(`[server]: Server is running at http://localhost:${env.PORT}`);
  startRealtimeFanout();
  startEmailOutbox();
});
