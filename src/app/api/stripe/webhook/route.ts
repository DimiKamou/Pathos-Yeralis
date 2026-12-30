import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { finalizePayment, markRefunded } from "@/lib/checkout";
import { prisma } from "@/lib/prisma";
import { getStripe, isStripeConfigured, webhookSecret } from "@/lib/stripe";

export const dynamic = "force-dynamic";

// Authoritative for paid orders: creates the order even if the shopper's
// browser never came back. Any thrown error becomes a 500, so Stripe retries.
// Subscribe the endpoint to: payment_intent.succeeded, charge.refunded
export async function POST(req: Request) {
  const secret = webhookSecret();
  if (!isStripeConfigured() || !secret) {
    return NextResponse.json({ ok: false, error: "Webhook not configured" }, { status: 503 });
  }

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(await req.text(), req.headers.get("stripe-signature") ?? "", secret);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "bad signature";
    return NextResponse.json({ ok: false, error: msg }, { status: 400 });
  }

  if (event.type === "payment_intent.succeeded") {
    const { id } = event.data.object;
    const { status } = await finalizePayment(id);
    if (status === "unknown") console.warn("[stripe] payment without a checkout record, ignored:", id);
  } else if (event.type === "charge.refunded") {
    // Refund issued from the Stripe dashboard. `refunded` is true only when full.
    const charge = event.data.object;
    if (charge.refunded && charge.payment_intent) {
      const order = await prisma.order.findUnique({
        where: { stripePaymentIntentId: String(charge.payment_intent) },
        include: { lines: true },
      });
      if (order) await markRefunded(order);
    }
  }

  return NextResponse.json({ received: true });
}
