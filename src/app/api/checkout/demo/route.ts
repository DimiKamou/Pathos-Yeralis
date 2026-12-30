import { NextResponse } from "next/server";
import type { z } from "zod";
import { priceCart, createOrder, type ContactInput } from "@/lib/orders";
import { paymentConfig } from "@/lib/stripe";
import { afterOrderCreated, checkoutSchema } from "@/lib/checkout";
import { serializeOrderForClient } from "@/lib/order-serialize";

// OFFLINE DEMO ONLY: simulates a successful card payment so the full
// card → "Thank you" → admin flow can be tested without Stripe or a network.
// Disabled when Stripe keys are present, and in production unless
// ALLOW_DEMO_CHECKOUT=1 (it records PAID orders without taking any money).
export async function POST(req: Request) {
  if (paymentConfig().mode !== "demo") {
    return NextResponse.json({ ok: false, error: "Demo payments are disabled." }, { status: 403 });
  }
  let data: z.infer<typeof checkoutSchema>;
  try {
    data = checkoutSchema.parse(await req.json());
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request" }, { status: 400 });
  }

  const priced = await priceCart(data.cart, data.discountCode);
  if (priced.lines.length === 0) {
    return NextResponse.json({ ok: false, error: "Your bag is empty" }, { status: 400 });
  }
  if (!priced.allAvailable) {
    return NextResponse.json(
      { ok: false, error: "Some items are no longer available", unavailable: priced.unavailable },
      { status: 409 },
    );
  }

  const contact: ContactInput = data.contact;
  let order;
  try {
    order = await createOrder({ contact, priced, payment: "Paid", method: "Card (demo)", isGift: data.isGift, giftMessage: data.giftMessage });
  } catch (e) {
    // Concurrency races that slip past the priceCart pre-check above.
    const code = (e as { code?: string }).code;
    if (code === "OUT_OF_STOCK") {
      return NextResponse.json({ ok: false, error: "Sorry — an item just sold out. Please review your cart." }, { status: 409 });
    }
    if (code === "DISCOUNT_LIMIT") {
      return NextResponse.json({ ok: false, error: "That discount code just reached its limit." }, { status: 409 });
    }
    throw e;
  }

  await afterOrderCreated(order);

  return NextResponse.json({ ok: true, order: serializeOrderForClient(order) });
}
