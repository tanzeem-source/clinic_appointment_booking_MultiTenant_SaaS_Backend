import crypto from 'crypto';
import { env } from '../config/env';

// Cryptographically secure 6-digit code (100000-999999). randomInt picks
// uniformly from the range, with no modulo bias.
export const generateOtp = (): string => {
  return crypto.randomInt(100000, 1000000).toString();
};

// Only the hash is ever stored, so the plain code isn't sitting in the database.
export const hashOtp = (otp: string): string => {
  return crypto.createHash('sha256').update(otp).digest('hex');
};

export const otpExpiryDate = (): Date => {
  return new Date(Date.now() + env.OTP_EXPIRY_MINUTES * 60 * 1000);
};