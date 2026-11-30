import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticateJWT, requireRole } from '../middlewares/auth.middleware';
import { createRateLimiter } from '../middlewares/rateLimit.middleware';
import { createBookingReservation, verifyBookingPayment, listMyBookings } from '../controllers/booking.controller';
import { listBookingReceipts, downloadBookingReceipt } from '../controllers/invoice.controller';

const router = Router();

// Booking attempts are abuse-prone, so this one is shared across servers.
const bookingLimiter = createRateLimiter({
  prefix: 'booking',
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: 'Too many booking attempts. Please try again later.'
});

// Downloads stay in this server's memory, to keep the Redis command budget
// for what matters.
const pdfLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many downloads. Please try again later.' }
});

router.post('/', authenticateJWT, requireRole(['PATIENT']), bookingLimiter, createBookingReservation);
router.post('/verify', authenticateJWT, requireRole(['PATIENT']), verifyBookingPayment);
router.get('/me', authenticateJWT, requireRole(['PATIENT']), listMyBookings);

// Receipts for the patient's own booking payments.
router.get('/receipts', authenticateJWT, requireRole(['PATIENT']), listBookingReceipts);
router.get('/receipts/:id/pdf', authenticateJWT, requireRole(['PATIENT']), pdfLimiter, downloadBookingReceipt);

export default router;