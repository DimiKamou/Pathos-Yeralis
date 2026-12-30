import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { prisma } from "@/lib/prisma";
import { getStripe, paymentConfig } from "@/lib/stripe";
import { POST as intentRoute } from "@/app/api/checkout/intent/route";
import { POST as completeRoute } from "@/app/api/checkout/complete/route";
import { POST as demoRoute } from "@/app/api/checkout/demo/route";
import { POST as webhookRoute } from "@/app/api/stripe/webhook/route";
import { PATCH as patchOrder } from "@/app/api/admin/orders/[id]/route";

// ── Fake Stripe API (signature checks stay real) ──
type Intent = { id: string; client_secret: string; status: string; amount: number; amount_received: number; currency: string; latest_charge: unknown };
let intents: Map<string, Intent>;
let refunds: string[];
let refundError: Error | null;
let seq = 0;
const stripe = getStripe();
Object.assign(stripe.paymentIntents, {
  create: async (p: { amount: number; currency: string }) => {
    const id = `pi_${++seq}`;
    const pi = { ...p, id, client_secret: `${id}_secret_s${seq}`, status: "requires_payment_method", amount_received: 0, latest_charge: null };
    intents.set(id, pi);
    return pi;
  },
  retrieve: async (id: string) => intents.get(id) ?? Promise.reject(new Error("No such payment_intent")),
  update: async (id: string, p: object) => Object.assign(intents.get(id)!, p),
  cancel: async (id: string) => Object.assign(intents.get(id)!, { status: "canceled" }),
});
Object.assign(stripe.refunds, {
  create: async ({ payment_intent }: { payment_intent: string }) => {
    if (refundError) throw refundError;
    if (refunds.includes(payment_intent)) throw Object.assign(new Error("already refunded"), { code: "charge_already_refunded" });
    refunds.push(payment_intent);
  },
});

const contact = { name: "Eleni P", email: "eleni@example.com", address: "Adrianou 1", city: "Athens", zip: "10555", country: "Greece" };
const post = (body: unknown) => new Request("http://x/", { method: "POST", body: JSON.stringify(body) });
const startCheckout = async (extra: object = {}) => {
  const res = await intentRoute(post({ cart: [{ id: "P1", variant: "S", qty: 1 }], contact, ...extra }));
  return { status: res.status, ...(await res.json()) };
};
const pay = (secret: string, wallet?: string) => {
  const pi = intents.get(secret.split("_secret_")[0])!;
  Object.assign(pi, {
    status: "succeeded",
    amount_received: pi.amount,
    latest_charge: { payment_method_details: { type: "card", card: { wallet: wallet ? { type: wallet } : null } } },
  });
  return pi.id;
};
const complete = async (clientSecret: string) => {
  const res = await completeRoute(post({ clientSecret }));
  return { status: res.status, ...(await res.json()) };
};
const webhook = (type: string, object: object) => {
  const payload = JSON.stringify({ id: "evt_1", object: "event", type, data: { object } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET! });
  return webhookRoute(new Request("http://x/", { method: "POST", body: payload, headers: { "stripe-signature": signature } }));
};
const stock = async () => (await prisma.product.findUniqueOrThrow({ where: { id: "P1" } })).stock;
const patch = (id: string, body: object) =>
  patchOrder(new Request("http://x/", { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

beforeEach(async () => {
  intents = new Map();
  refunds = [];
  refundError = null;
  await prisma.order.deleteMany();
  await prisma.pendingCheckout.deleteMany();
  await prisma.product.deleteMany();
  await prisma.discount.deleteMany();
  await prisma.product.create({ data: { id: "P1", name: "Ring", art: "ring", collection: "Aegean", priceCents: 4000, stock: 2 } });
});

test("webhook alone creates the order when the browser never returns", async () => {
  const { clientSecret, totalCents } = await startCheckout({ isGift: true, giftMessage: "Χρόνια πολλά" });
  assert.equal(totalCents, 4500); // 40 + 5 shipping
  const id = pay(clientSecret, "apple_pay");
  assert.equal((await webhook("payment_intent.succeeded", { id })).status, 200);
  const order = await prisma.order.findUniqueOrThrow({ where: { stripePaymentIntentId: id }, include: { lines: true } });
  assert.deepEqual(
    [order.payment, order.method, order.totalCents, order.shipCity, order.giftMessage, order.lines[0].name],
    ["Paid", "Apple Pay", 4500, "Athens", "Χρόνια πολλά", "Ring · S"],
  );
  assert.equal(await stock(), 1);
});

test("racing webhook + browser produce one order, even for the last unit", async () => {
  await prisma.product.update({ where: { id: "P1" }, data: { stock: 1 } });
  const { clientSecret } = await startCheckout();
  const id = pay(clientSecret);
  const results = await Promise.all([complete(clientSecret), webhook("payment_intent.succeeded", { id }), complete(clientSecret), webhook("payment_intent.succeeded", { id })]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200]);
  assert.equal(await prisma.order.count(), 1);
  assert.equal(await stock(), 0);
  assert.deepEqual(refunds, []);
});

test("sold out while paying: refunded once, no order", async () => {
  const { clientSecret } = await startCheckout();
  await prisma.product.update({ where: { id: "P1" }, data: { stock: 0 } });
  const id = pay(clientSecret);
  refundError = new Error("Stripe is down");
  await assert.rejects(webhook("payment_intent.succeeded", { id })); // 500 → Stripe retries
  refundError = null;
  await prisma.product.update({ where: { id: "P1" }, data: { stock: 5 } }); // restocked meanwhile: still a refund
  assert.equal((await complete(clientSecret)).code, "refunded");
  assert.equal((await webhook("payment_intent.succeeded", { id })).status, 200);
  assert.deepEqual(refunds, [id]);
  assert.equal(await prisma.order.count(), 0);
  assert.equal(await stock(), 5);
});

test("price and discount changes after payment don't void it", async () => {
  await prisma.discount.create({ data: { code: "ONCE", label: "10%", pct: 0.1, maxUses: 1 } });
  const { clientSecret } = await startCheckout({ discountCode: "ONCE" });
  pay(clientSecret);
  await prisma.product.update({ where: { id: "P1" }, data: { priceCents: 9900 } });
  await prisma.discount.update({ where: { code: "ONCE" }, data: { uses: 1 } });
  const res = await complete(clientSecret);
  assert.equal(res.order.totalEur, 41);
});

test("re-pricing reuses the intent; a paid one can't be replaced", async () => {
  const a = await startCheckout();
  const b = await startCheckout({ clientSecret: a.clientSecret, cart: [{ id: "P1", qty: 2 }] });
  assert.equal(b.clientSecret, a.clientSecret);
  assert.equal(b.totalCents, 8500);
  pay(a.clientSecret);
  const c = await startCheckout({ clientSecret: a.clientSecret });
  assert.deepEqual([c.status, c.code], [409, "already_paid"]);
});

test("stock is checked across variants before charging", async () => {
  const res = await startCheckout({ cart: [{ id: "P1", variant: "S", qty: 1 }, { id: "P1", variant: "M", qty: 2 }] });
  assert.equal(res.status, 409);
  assert.equal(intents.size, 0);
});

test("complete rejects unpaid, async and foreign payments", async () => {
  const { clientSecret } = await startCheckout();
  const id = clientSecret.split("_secret_")[0];
  assert.equal((await complete(clientSecret)).code, "not_paid");
  assert.equal((await complete(`${id}_secret_guess`)).status, 404);
  intents.get(id)!.status = "processing";
  assert.equal((await complete(clientSecret)).processing, true);
  assert.equal(await prisma.order.count(), 0);
});

test("webhook rejects bad signatures and ignores unrelated payments", async () => {
  const forged = new Request("http://x/", { method: "POST", body: "{}", headers: { "stripe-signature": "t=1,v1=x" } });
  assert.equal((await webhookRoute(forged)).status, 400);
  assert.equal((await webhook("payment_intent.succeeded", { id: "pi_other" })).status, 200);
});

test("admin refund: nothing changes unless Stripe accepts; restocks once", async () => {
  const { clientSecret } = await startCheckout();
  const id = pay(clientSecret);
  const { order } = await complete(clientSecret);
  refundError = new Error("Insufficient funds");
  assert.equal((await patch(order.id, { payment: "Refunded" })).status, 502);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).payment, "Paid");
  assert.equal(await stock(), 1);
  refundError = null;
  assert.equal((await patch(order.id, { payment: "Refunded" })).status, 200);
  await webhook("charge.refunded", { refunded: true, payment_intent: id });
  assert.equal(await stock(), 2);
  assert.equal((await patch(order.id, { payment: "Paid" })).status, 409);
});

test("dashboard refund syncs the order; partial refunds don't", async () => {
  const { clientSecret } = await startCheckout();
  const id = pay(clientSecret);
  const { order } = await complete(clientSecret);
  await webhook("charge.refunded", { refunded: false, payment_intent: id });
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).payment, "Paid");
  await webhook("charge.refunded", { refunded: true, payment_intent: id });
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).payment, "Refunded");
  assert.equal(await stock(), 2);
});

test("payment mode: free 'paid' orders are impossible in production", async () => {
  const saved = { ...process.env };
  const env = process.env as Record<string, string | undefined>;
  try {
    assert.equal(paymentConfig().mode, "stripe");
    env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = "pk_live_fake0000000000";
    assert.equal(paymentConfig().mode, "bank"); // mixed modes
    env.STRIPE_SECRET_KEY = "sk_test_xxx";
    env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = "pk_test_xxx";
    assert.equal(paymentConfig().mode, "demo"); // placeholders = unset
    env.NODE_ENV = "production";
    assert.equal(paymentConfig().mode, "bank");
    assert.equal((await demoRoute(post({ cart: [{ id: "P1", qty: 1 }], contact }))).status, 403);
    env.ALLOW_DEMO_CHECKOUT = "1";
    assert.equal(paymentConfig().mode, "demo");
  } finally {
    Object.assign(process.env, saved);
    delete process.env.ALLOW_DEMO_CHECKOUT;
  }
});
