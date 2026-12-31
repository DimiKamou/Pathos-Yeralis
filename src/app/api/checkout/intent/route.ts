import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { checkoutSchema, type CheckoutSnapshot } from "@/lib/checkout";
import { countryCode, priceCart } from "@/lib/orders";
import { rateLimit } from "@/lib/rate-limit";
import { getStripe, isStripeConfigured } from "@/lib/stripe";

const schema = checkoutSchema.extend({
  // When present, the existing intent is re-priced instead of creating a new
  // one, so changing the discount mid-checkout keeps the same card field.
  clientSecret: z.string().optional().nullable(),
});

const SNAPSHOT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Prices the cart server-side, creates/updates the PaymentIntent, and stores
// the snapshot that finalizePayment() later turns into an order.
export async function POST(req: Request) {
  if (!isStripeConfigured()) {
    return NextResponse.json({ ok: false, error: "Online payment is unavailable. Please use bank transfer." }, { status: 503 });
  }
  // Slow down card-testing bots, which need a stream of fresh intents.
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const { ok: allowed, retryAfter } = rateLimit("intent:" + ip, 60, 5 * 60 * 1000);
  if (!allowed) {
    return NextResponse.json(
      { ok: false, error: "Too many attempts. Please try again in a few minutes." },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }

  let data: z.infer<typeof schema>;
  try {
    data = schema.parse(await req.json());
  } catch {
    return NextResponse.json({ ok: false, error: "Please check your details and try again." }, { status: 400 });
  }

  const priced = await priceCart(data.cart, data.discountCode);
  if (priced.lines.length === 0) {
    return NextResponse.json({ ok: false, error: "Your bag is empty" }, { status: 400 });
  }
  if (!priced.allAvailable) {
    return NextResponse.json(
      {
        ok: false,
        error: "No longer available: " + priced.unavailable.map((u) => `${u.name} (${u.reason})`).join(", "),
        unavailable: priced.unavailable,
      },
      { status: 409 },
    );
  }
  if (priced.totalCents < 50) {
    return NextResponse.json({ ok: false, error: "Online payment needs a total of at least €0.50." }, { status: 400 });
  }

  const { contact } = data;
  const params = {
    amount: priced.totalCents,
    metadata: { discountCode: priced.discount?.code ?? "", email: contact.email },
    shipping: {
      name: contact.name,
      address: {
        line1: contact.address ?? "",
        city: contact.city ?? "",
        postal_code: contact.zip ?? "",
        country: countryCode(contact.country),
      },
    },
  };

  try {
    const stripe = getStripe();
    let intent: Stripe.PaymentIntent | null = null;

    if (data.clientSecret) {
      const current = await stripe.paymentIntents.retrieve(data.clientSecret.split("_secret_")[0]);
      if (current.client_secret === data.clientSecret) {
        if (current.status === "succeeded" || current.status === "processing") {
          // Already paid: never hand out a second intent for the same checkout.
          return NextResponse.json({ ok: false, code: "already_paid", error: "This payment has already been submitted." }, { status: 409 });
        }
        if (current.status === "requires_payment_method" || current.status === "requires_confirmation") {
          intent = await stripe.paymentIntents.update(current.id, params);
        } else if (current.status !== "canceled") {
          // Stuck mid-authentication: cancel so the old one can't also be paid.
          await stripe.paymentIntents.cancel(current.id);
        }
      }
    }
    intent ??= await stripe.paymentIntents.create({
      ...params,
      currency: "eur",
      automatic_payment_methods: { enabled: true },
    });

    const snapshot = JSON.stringify({
      priced,
      contact,
      isGift: data.isGift,
      giftMessage: data.giftMessage,
    } satisfies CheckoutSnapshot);
    await prisma.pendingCheckout.upsert({
      where: { paymentIntentId: intent.id },
      create: { paymentIntentId: intent.id, snapshot },
      update: { snapshot },
    });
    // Don't hoard personal data from checkouts that never completed.
    await prisma.pendingCheckout
      .deleteMany({ where: { updatedAt: { lt: new Date(Date.now() - SNAPSHOT_TTL_MS) } } })
      .catch(() => {});

    return NextResponse.json({ ok: true, clientSecret: intent.client_secret, totalCents: priced.totalCents });
  } catch (e) {
    console.error("[checkout] could not prepare payment:", e);
    return NextResponse.json({ ok: false, error: "Could not start the payment. Please try again." }, { status: 502 });
  }
}
