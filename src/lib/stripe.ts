import Stripe from "stripe";

// Server-side Stripe client. Lazily constructed so the app builds without keys.
let _stripe: Stripe | null = null;

// Read env at RUNTIME (dynamic lookup): Next inlines `process.env.NEXT_PUBLIC_*`
// at build time, which would require a rebuild after adding or rotating keys.
// The "xxx" placeholders from .env.example count as unset.
function env(name: string): string {
  const v = (process.env[name] || "").trim();
  return /_x+$/.test(v) ? "" : v;
}

export function getStripe(): Stripe {
  if (!_stripe) {
    const key = env("STRIPE_SECRET_KEY");
    if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
    _stripe = new Stripe(key);
  }
  return _stripe;
}

export const webhookSecret = (): string => env("STRIPE_WEBHOOK_SECRET");

export type PaymentConfig =
  | { mode: "stripe"; publishableKey: string; testMode: boolean }
  | { mode: "demo" } // simulated card payments — never in production by default
  | { mode: "bank" }; // bank transfer only

// Single source of truth for which payment methods checkout offers. The client
// gets it from /api/checkout/config, so UI and API can't disagree.
export function paymentConfig(): PaymentConfig {
  const secret = env("STRIPE_SECRET_KEY");
  const publishable = env("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY");
  if (!secret && !publishable) {
    // The demo route records PAID orders without money changing hands, so a
    // production deploy must opt in explicitly.
    const demo = process.env.NODE_ENV !== "production" || process.env.ALLOW_DEMO_CHECKOUT === "1";
    return { mode: demo ? "demo" : "bank" };
  }
  const s = secret.match(/^(?:sk|rk)_(test|live)_/);
  const p = publishable.match(/^pk_(test|live)_/);
  if (!s || !p || s[1] !== p[1]) {
    console.error("[stripe] Card payments are OFF: secret/publishable keys are missing, malformed, or mix test and live mode.");
    return { mode: "bank" };
  }
  if (!webhookSecret()) {
    console.error("[stripe] STRIPE_WEBHOOK_SECRET is not set: payments whose browser drops off will NOT become orders.");
  }
  return { mode: "stripe", publishableKey: publishable, testMode: p[1] === "test" };
}

export const isStripeConfigured = (): boolean => paymentConfig().mode === "stripe";
