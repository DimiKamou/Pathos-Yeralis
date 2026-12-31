import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { serializeOrderForClient } from "@/lib/order-serialize";
import { markRefunded, refundPayment } from "@/lib/checkout";
import { sendShippedEmail } from "@/lib/email";

const schema = z.object({
  payment: z.enum(["Paid", "Awaiting payment", "Refunded"]).optional(),
  fulfillment: z.enum(["Unfulfilled", "Shipped", "Delivered"]).optional(),
  trackingCarrier: z.string().max(60).nullable().optional(),
  trackingNumber: z.string().max(120).nullable().optional(),
  note: z.string().max(2000).nullable().optional(),
});

// Update order status. Marking Refunded restocks the items (+ refunds via
// Stripe for online payments); marking Shipped emails the customer.
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let data: z.infer<typeof schema>;
  try {
    data = schema.parse(await req.json());
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid status" }, { status: 400 });
  }

  const existing = await prisma.order.findUnique({ where: { id }, include: { lines: true } });
  if (!existing) {
    return NextResponse.json({ ok: false, error: "Order not found" }, { status: 404 });
  }

  const wantsRefund = data.payment === "Refunded" && existing.payment !== "Refunded";
  const becomingShipped = data.fulfillment === "Shipped" && existing.fulfillment !== "Shipped";

  if (existing.payment === "Refunded" && data.payment && data.payment !== "Refunded") {
    return NextResponse.json({ ok: false, error: "A refunded order can't be reopened." }, { status: 409 });
  }

  if (wantsRefund) {
    // Money first: only mark the order refunded once Stripe has accepted it.
    if (existing.stripePaymentIntentId) {
      try {
        await refundPayment(existing.stripePaymentIntentId);
      } catch (err) {
        console.error("[refund] Stripe refund failed:", err);
        return NextResponse.json(
          { ok: false, error: "Stripe did not accept the refund, so nothing was changed. " + (err instanceof Error ? err.message : "") },
          { status: 502 },
        );
      }
    }
    await markRefunded(existing);
  }

  const order = await prisma.order.update({ where: { id }, data, include: { lines: true } });

  if (becomingShipped) {
    await sendShippedEmail({
      number: order.number,
      customer: order.customer,
      email: order.email,
      trackingCarrier: order.trackingCarrier,
      trackingNumber: order.trackingNumber,
    });
  }

  return NextResponse.json({ ok: true, order: serializeOrderForClient(order) });
}
