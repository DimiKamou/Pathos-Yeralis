import { NextResponse } from "next/server";
import { z } from "zod";
import { finalizePayment } from "@/lib/checkout";
import { getStripe, isStripeConfigured } from "@/lib/stripe";
import { serializeOrderForClient } from "@/lib/order-serialize";

// The client secret (not just the id) proves the caller owns this payment,
// since the response contains the customer's name and address.
const schema = z.object({ clientSecret: z.string().regex(/^pi_\w+_secret_\w+$/) });

// Gives the shopper their confirmation right after paying. The webhook does the
// same job independently, so losing this request never loses an order.
export async function POST(req: Request) {
  if (!isStripeConfigured()) {
    return NextResponse.json({ ok: false, error: "Stripe is not configured" }, { status: 503 });
  }
  let clientSecret: string;
  try {
    ({ clientSecret } = schema.parse(await req.json()));
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request" }, { status: 400 });
  }

  const intent = await getStripe().paymentIntents.retrieve(clientSecret.split("_secret_")[0]);
  if (intent.client_secret !== clientSecret) {
    return NextResponse.json({ ok: false, error: "Payment not found" }, { status: 404 });
  }
  if (intent.status === "processing") return NextResponse.json({ ok: true, processing: true });
  if (intent.status !== "succeeded") {
    return NextResponse.json(
      { ok: false, code: "not_paid", error: "The payment was not completed. You have not been charged." },
      { status: 402 },
    );
  }

  const result = await finalizePayment(intent.id);
  if (result.status === "paid") return NextResponse.json({ ok: true, order: serializeOrderForClient(result.order) });
  if (result.status === "refunded") {
    return NextResponse.json(
      { ok: false, code: "refunded", error: "Sorry, an item sold out while you were paying. Your payment has been refunded in full." },
      { status: 409 },
    );
  }
  console.error("[checkout] succeeded payment has no checkout record:", intent.id);
  return NextResponse.json({ ok: false, error: "Order not found" }, { status: 404 });
}
