import { Request, Response } from "express";
import { pool } from "../config/db";
import { env } from "../config/env";
import { razorpay } from "../config/razorpay";
import { AuthenticatedRequest } from "../middlewares/auth.middleware";
import { asyncHandler, AppError } from "../middlewares/error.middleware";
import { VerifyPaymentSchema } from "../schemas/payment.schemas";
import {
  activateSubscription,
  fetchCapturedPayment,
  isSubscriptionActive,
  verifyPaymentSignature,
  verifyWebhookSignature,
} from "../services/payment.service";
import { confirmBooking, processRefund } from "../services/booking.service";

const DAY_MS = 24 * 60 * 60 * 1000;

type SubscriptionState =
  | "NOT_SUBSCRIBED"
  | "ACTIVE"
  | "EXPIRING_SOON"
  | "EXPIRED"
  | "INACTIVE";

// A plain-language state for a frontend banner. EXPIRING_SOON means 7 days or
// less remain, matching the first reminder.
const describeSubscription = (
  status: string,
  expiresAtRaw: Date | string | null,
): { state: SubscriptionState; daysRemaining: number | null } => {
  const expiresAt = expiresAtRaw ? new Date(expiresAtRaw) : null;

  if (!expiresAt) {
    return {
      state: status === "ACTIVE" ? "ACTIVE" : "NOT_SUBSCRIBED",
      daysRemaining: null,
    };
  }

  const msLeft = expiresAt.getTime() - Date.now();
  if (msLeft <= 0) return { state: "EXPIRED", daysRemaining: 0 };

  const daysRemaining = Math.ceil(msLeft / DAY_MS);
  if (status !== "ACTIVE") return { state: "INACTIVE", daysRemaining };

  return {
    state: daysRemaining <= 7 ? "EXPIRING_SOON" : "ACTIVE",
    daysRemaining,
  };
};

export const getSubscription = asyncHandler(
  async (req: AuthenticatedRequest, res: Response) => {
    const tenantId = req.user?.tenantId;
    if (!tenantId)
      throw new AppError("No clinic associated with this account.", 400);

    const result = await pool.query(
      'SELECT "subscriptionStatus", "subscriptionExpiresAt" FROM "Tenant" WHERE id = $1',
      [tenantId],
    );
    const tenant = result.rows[0];
    if (!tenant) throw new AppError("Clinic not found.", 404);

    const { state, daysRemaining } = describeSubscription(
      tenant.subscriptionStatus,
      tenant.subscriptionExpiresAt,
    );

    return res.status(200).json({
      subscriptionStatus: tenant.subscriptionStatus,
      subscriptionExpiresAt: tenant.subscriptionExpiresAt,
      isActive: isSubscriptionActive(
        tenant.subscriptionStatus,
        tenant.subscriptionExpiresAt,
      ),
      state,
      daysRemaining,
      priceInr: env.SUBSCRIPTION_AMOUNT_PAISE / 100,
      periodDays: env.SUBSCRIPTION_PERIOD_DAYS,
    });
  },
);

export const createSubscriptionOrder = asyncHandler(
  async (req: AuthenticatedRequest, res: Response) => {
    const tenantId = req.user?.tenantId;
    if (!tenantId)
      throw new AppError("No clinic associated with this account.", 400);

    const order = await razorpay.orders.create({
      amount: env.SUBSCRIPTION_AMOUNT_PAISE,
      currency: "INR",
      receipt: `sub_${tenantId.slice(0, 8)}_${Date.now()}`, // Razorpay caps receipts at 40 chars
      notes: { tenantId, purpose: "SUBSCRIPTION" },
    });

    await pool.query(
      `INSERT INTO "Payment" ("tenantId", purpose, "razorpayOrderId", amount, currency)
     VALUES ($1, 'SUBSCRIPTION', $2, $3, 'INR')`,
      [tenantId, order.id, env.SUBSCRIPTION_AMOUNT_PAISE],
    );

    return res.status(201).json({
      orderId: order.id,
      amount: env.SUBSCRIPTION_AMOUNT_PAISE,
      currency: "INR",
      keyId: env.RAZORPAY_KEY_ID, // public by design; the secret never leaves the server
    });
  },
);

// Called by the browser after Checkout succeeds.
export const verifySubscriptionPayment = asyncHandler(
  async (req: AuthenticatedRequest, res: Response) => {
    const tenantId = req.user?.tenantId;
    if (!tenantId)
      throw new AppError("No clinic associated with this account.", 400);

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } =
      VerifyPaymentSchema.parse(req.body);

    // Tenant ownership: a clinic can only confirm orders it created itself.
    const orderRes = await pool.query(
      'SELECT id FROM "Payment" WHERE "razorpayOrderId" = $1 AND "tenantId" = $2',
      [razorpay_order_id, tenantId],
    );
    if (orderRes.rows.length === 0) throw new AppError("Order not found.", 404);

    if (
      !verifyPaymentSignature(
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
      )
    ) {
      throw new AppError("Payment verification failed.", 400);
    }

    // The signature only proves the browser holds a real order/payment pair.
    // Ask Razorpay directly whether the money was captured, for this order,
    // in INR, and for how much.
    const check = await fetchCapturedPayment(
      razorpay_order_id,
      razorpay_payment_id,
    );

    if (!check.ok) {
      if (check.reason === "FETCH_FAILED") {
        throw new AppError(
          "Could not confirm the payment with Razorpay right now. Please try again shortly.",
          502,
        );
      }
      if (check.reason === "NOT_CAPTURED") {
        // Payment exists but isn't captured yet. The payment.captured webhook
        // will activate the subscription when it is.
        return res.status(202).json({
          message:
            "Payment received but not captured yet. Your subscription will activate automatically once it is.",
        });
      }
      console.error(
        `Subscription verify rejected (${check.reason}) for order ${razorpay_order_id}, payment ${razorpay_payment_id}`,
      );
      throw new AppError("Payment verification failed.", 400);
    }

    const result = await activateSubscription(
      razorpay_order_id,
      razorpay_payment_id,
      check.amount,
    );

    if (result === "AMOUNT_MISMATCH") {
      throw new AppError(
        "Payment amount does not match the order. Please contact support.",
        400,
      );
    }
    if (result === "UNKNOWN_ORDER") {
      throw new AppError("Order not found.", 404);
    }
    if (result === "ALREADY_PAID") {
      return res
        .status(200)
        .json({
          message: "This payment was already applied. Subscription is active.",
        });
    }

    return res
      .status(200)
      .json({ message: "Payment verified. Subscription is active." });
  },
);

// Server-to-server call from Razorpay. Needs the RAW body (see server.ts).
export const handleWebhook = asyncHandler(
  async (req: Request, res: Response) => {
    const signature = req.header("x-razorpay-signature");
    const rawBody = req.body as Buffer;

    if (
      !signature ||
      !Buffer.isBuffer(rawBody) ||
      !verifyWebhookSignature(rawBody, signature)
    ) {
      throw new AppError("Invalid webhook signature.", 400);
    }

    const event = JSON.parse(rawBody.toString("utf8"));

    if (event.event === "payment.captured") {
      const payment = event.payload?.payment?.entity;
      if (payment?.order_id && payment?.id) {
        // An order id belongs to exactly one of Payment (subscriptions) or
        // BookingPayment (appointments) — try subscriptions first.
        const subResult = await activateSubscription(
          payment.order_id,
          payment.id,
          payment.amount,
        );

        if (subResult === "UNKNOWN_ORDER") {
          const outcome = await confirmBooking(
            payment.order_id,
            payment.id,
            payment.amount,
          );

          if (outcome === "REFUND_NEEDED") {
            const refund = await processRefund(payment.order_id);
            if (refund === "FAILED") {
              // A non-2xx makes Razorpay re-send this event later, which
              // retries the refund — that's the retry mechanism.
              throw new AppError(
                "Refund could not be completed yet; will retry.",
                500,
              );
            }
          } else if (outcome === "UNKNOWN_ORDER") {
            console.warn(
              `Webhook: order ${payment.order_id} not found in Payment or BookingPayment`,
            );
          }
        } else if (subResult === "AMOUNT_MISMATCH") {
          console.warn(
            `Webhook subscription AMOUNT_MISMATCH for order ${payment.order_id}`,
          );
        }
      }
    }

    // 200 for a valid signature so Razorpay doesn't retry events we
    // deliberately ignore. Real failures throw above (-> 500 -> retry).
    return res.status(200).json({ received: true });
  },
);
