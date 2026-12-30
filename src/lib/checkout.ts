// Shared checkout logic: request schema, post-order side effects, and turning a
// succeeded Stripe payment into an order. The browser (/checkout/complete) and
// the Stripe webhook both call finalizePayment(); whichever arrives first wins.
import type Stripe from "stripe";
import type { Order, OrderLine } from "@prisma/client";
import { z } from "zod";
import { prisma } from "./prisma";
import { createOrder, type ContactInput, type PricedCart } from "./orders";
import { getStripe } from "./stripe";
import { sendAutoRefundEmail, sendOrderEmail } from "./email";

export const checkoutSchema = z.object({
  cart: z.array(z.object({ id: z.string(), variant: z.string().optional(), qty: z.number() })),
  discountCode: z.string().optional().nullable(),
  contact: z.object({
    name: z.string(),
    email: z.string().email(),
    address: z.string().optional(),
    city: z.string().optional(),
    zip: z.string().optional(),
    country: z.string().optional(),
  }),
  isGift: z.boolean().optional(),
  giftMessage: z.string().max(500).optional().nullable(),
});

type FullOrder = Order & { lines: OrderLine[] };

// What the shopper agreed to pay for, frozen when the PaymentIntent is priced.
// Later price/discount edits therefore can't invalidate a completed payment.
export interface CheckoutSnapshot {
  priced: PricedCart;
  contact: ContactInput;
  isGift?: boolean;
  giftMessage?: string | null;
}

// Best-effort side effects of a new order (never block the confirmation).
export async function afterOrderCreated(order: FullOrder): Promise<void> {
  const email = order.email.toLowerCase();
  await prisma.subscriber
    .upsert({ where: { email }, update: {}, create: { email, source: "Checkout" } })
    .catch(() => {});
  await sendOrderEmail({
    number: order.number,
    customer: order.customer,
    email: order.email,
    payment: order.payment,
    method: order.method,
    totalEur: order.totalCents / 100,
    lines: order.lines.map((l) => ({ name: l.name, qty: l.qty, priceEur: l.priceCents / 100 })),
  });
}

// "Card", "Apple Pay", "Klarna", … from the charge itself, not the client.
function methodLabel(charge: Stripe.Charge | null): string {
  const d = charge?.payment_method_details;
  const type = d?.card?.wallet?.type ?? d?.type ?? "card";
  return type
    .split("_")
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

// Refund a payment in full. "Already refunded" is success, which also makes
// this safe to retry without an idempotency key replaying an old failure.
export async function refundPayment(paymentIntentId: string): Promise<void> {
  try {
    await getStripe().refunds.create({ payment_intent: paymentIntentId });
  } catch (e) {
    if ((e as { code?: string }).code !== "charge_already_refunded") throw e;
  }
}

export type FinalizeResult = { status: "paid"; order: FullOrder } | { status: "refunded" } | { status: "unknown" };

// Idempotent and race-safe. Throws on transient failures so the webhook
// answers 5xx and Stripe retries.
export async function finalizePayment(paymentIntentId: string): Promise<FinalizeResult> {
  const lookup = () =>
    prisma.order.findUnique({ where: { stripePaymentIntentId: paymentIntentId }, include: { lines: true } });

  const existing = await lookup();
  if (existing) return { status: "paid", order: existing };

  const pending = await prisma.pendingCheckout.findUnique({ where: { paymentIntentId } });
  if (!pending) return { status: "unknown" }; // not created by this shop's checkout
  const snap = JSON.parse(pending.snapshot) as CheckoutSnapshot;

  if (pending.status === "open") {
    const intent = await getStripe().paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
    if (intent.status !== "succeeded") throw new Error(`Payment ${paymentIntentId} is ${intent.status}, not succeeded`);
    try {
      if (intent.amount_received !== snap.priced.totalCents || intent.currency !== "eur") {
        throw Object.assign(new Error("Paid amount differs from the order total"), { code: "AMOUNT_MISMATCH" });
      }
      const order = await createOrder({
        ...snap,
        payment: "Paid",
        method: methodLabel(intent.latest_charge as Stripe.Charge | null),
        stripePaymentIntentId: paymentIntentId,
      });
      await afterOrderCreated(order);
      return { status: "paid", order };
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code !== "OUT_OF_STOCK" && code !== "AMOUNT_MISMATCH" && code !== "ALREADY_FINALIZED") throw e;
      if (code !== "ALREADY_FINALIZED") {
        console.error(`[checkout] refunding ${paymentIntentId}: ${code}`);
        // Same row createOrder claims, so a payment is either an order or a refund.
        await prisma.pendingCheckout.updateMany({
          where: { paymentIntentId, status: "open" },
          data: { status: "refunding" },
        });
      }
      const order = await lookup(); // the concurrent caller may have won
      if (order) return { status: "paid", order };
    }
  }

  // "refunding" survives a crash or Stripe outage: the next retry resumes here.
  await refundPayment(paymentIntentId);
  const done = await prisma.pendingCheckout.updateMany({
    where: { paymentIntentId, status: "refunding" },
    data: { status: "refunded" },
  });
  if (done.count === 1) {
    await sendAutoRefundEmail({ customer: snap.contact.name, email: snap.contact.email, totalEur: snap.priced.totalCents / 100 });
  }
  return { status: "refunded" };
}

// Flip an order to Refunded and restock it, exactly once.
export async function markRefunded(order: FullOrder): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const claim = await tx.order.updateMany({
      where: { id: order.id, payment: { not: "Refunded" } },
      data: { payment: "Refunded" },
    });
    if (claim.count !== 1) return;
    for (const l of order.lines) {
      if (!l.productId) continue;
      await tx.product.updateMany({
        where: { id: l.productId },
        data: { stock: { increment: l.qty }, sold: { decrement: l.qty } },
      });
    }
    await tx.product.updateMany({ where: { sold: { lt: 0 } }, data: { sold: 0 } });
  });
}
