import { Router } from "express";
import { createRateLimiter } from "../middlewares/rateLimit.middleware";
import { authenticateJWT } from "../middlewares/auth.middleware";
import {
  registerPatient,
  registerClinic,
  verifyOTP,
  resendOtp,
  login,
  logout,
  logoutAll,
  forgotPassword,
  resetPassword,
} from "../controllers/auth.controller";

const router = Router();

// Shared across servers when Redis is available (see rateLimit.middleware.ts).
const otpLimiter = createRateLimiter({
  prefix: "otp",
  windowMs: 10 * 60 * 1000,
  limit: 10,
  message: "Too many requests. Please try again later.",
});

const authLimiter = createRateLimiter({
  prefix: "auth",
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: "Too many requests. Please try again later.",
});

router.post("/register-patient", authLimiter, registerPatient);
router.post("/register-clinic", authLimiter, registerClinic);
router.post("/verify-otp", otpLimiter, verifyOTP);
router.post("/resend-otp", otpLimiter, resendOtp);
router.post("/login", authLimiter, login);
router.post("/logout", logout); // this device only; no login needed to clear a cookie
router.post("/logout-all", authLimiter, authenticateJWT, logoutAll); // every device
router.post("/forgot-password", otpLimiter, forgotPassword);
router.post("/reset-password", otpLimiter, resetPassword);

export default router;
