import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticateJWT, requireRole } from '../middlewares/auth.middleware';
import { requireActiveSubscription } from '../middlewares/subscription.middleware';
import { cacheResponse } from '../middlewares/cache.middleware';
import {
  createDoctor,
  listMyDoctors,
  updateDoctor,
  setWeeklyAvailability,
  addOverride,
  removeOverride,
  getDoctorAvailability
} from '../controllers/doctor.controller';
import { searchDoctors, listSpecializations } from '../controllers/search.controller';
import { streamDoctorAvailability } from '../controllers/stream.controller';
import { listDoctorReviews } from '../controllers/review.controller';

const router = Router();

const searchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false
});

// Limits how often a connection can be opened, on top of the cap on how many
// can be open at once.
const streamLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many live connections. Please try again later.' }
});

// Public search. Registered first, before any "/:id" route, so "search" and
// "specializations" are never mistaken for a doctor id. Results are kept in
// memory for a short time (SEARCH_CACHE_SECONDS).
router.get(
  '/search',
  searchLimiter,
  cacheResponse('doctor-search', ['city', 'specialization', 'q', 'maxFeeInr', 'minRating', 'sort', 'page', 'limit']),
  searchDoctors
);
router.get('/specializations', searchLimiter, cacheResponse('specializations', ['city']), listSpecializations);

// Clinic-admin routes that change what a clinic offers need an active
// subscription.
router.post('/', authenticateJWT, requireRole(['CLINIC_ADMIN']), requireActiveSubscription, createDoctor);
router.get('/me', authenticateJWT, requireRole(['CLINIC_ADMIN']), requireActiveSubscription, listMyDoctors);
router.put('/:id', authenticateJWT, requireRole(['CLINIC_ADMIN']), requireActiveSubscription, updateDoctor);
router.put(
  '/:id/availability',
  authenticateJWT,
  requireRole(['CLINIC_ADMIN']),
  requireActiveSubscription,
  setWeeklyAvailability
);

// Marking a doctor unavailable (and reopening the day) deliberately does NOT
// need an active subscription. An override only removes slots, it never
// creates bookings, and a lapsed clinic must still be able to flag patients
// who have already paid so it can move or refund them.
router.post('/:id/overrides', authenticateJWT, requireRole(['CLINIC_ADMIN']), addOverride);
router.delete('/:id/overrides/:overrideId', authenticateJWT, requireRole(['CLINIC_ADMIN']), removeOverride);

// Public — a GET on the same "/:id/availability" path as the admin PUT
// above; Express distinguishes them by method, so this is safe.
router.get('/:id/availability', getDoctorAvailability);

// Live updates for the availability above: a long-lived stream of change
// events. Public, like the availability itself.
router.get('/:id/availability/stream', streamLimiter, streamDoctorAvailability);

router.get('/:id/reviews', listDoctorReviews);

export default router;