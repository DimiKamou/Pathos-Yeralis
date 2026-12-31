"use client";

// 3-step checkout (Details → Payment → Review) ported from the prototype, with
// the demo card fields replaced by Stripe's Payment Element (cards, Apple/Google
// Pay and whatever else is enabled in the Stripe dashboard) plus the manual
// bank-transfer flow. All money is recomputed server-side; this component only
// displays + collects.
import { useEffect, useRef, useState } from "react";
import {
  Elements,
  PaymentElement,
  useElements,
  useStripe,
} from "@stripe/react-stripe-js";
import { useShop } from "./shop-context";
import { eur } from "@/lib/money";
import { ArtBox } from "./product-art";
import { DiscountField } from "./DiscountField";
import { getStripePromise, elementsAppearance } from "./stripe-client";
import { BankIcon, CardIcon, CloseIcon, CopyIcon, LockIcon } from "./icons";
import type { BankDetails } from "@/lib/bank";
import type { CommerceSetting } from "@/lib/types";
import type { ClientOrder } from "@/lib/order-serialize";
import type { PaymentConfig } from "@/lib/stripe";

const COUNTRY_CODE: Record<string, string> = {
  Greece: "GR",
  Germany: "DE",
  France: "FR",
  Italy: "IT",
  Ireland: "IE",
  Netherlands: "NL",
  Spain: "ES",
  Portugal: "PT",
};

type Method = "card" | "bank";
type Mode = PaymentConfig["mode"] | "loading";

// Full-panel outcomes other than a confirmed order.
interface Notice {
  title: string;
  body: string;
  busy?: boolean;
}

interface Info {
  name: string;
  email: string;
  address: string;
  city: string;
  zip: string;
  country: string;
}

function CheckBig() {
  return (
    <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

export function Checkout({ bank, commerce }: { bank: BankDetails; commerce: CommerceSetting }) {
  const { checkout, setCheckout, items, subtotal, clear, discount, discountAmount, freeShipCode, lockCheckout } = useShop();
  const [step, setStep] = useState(0);
  const [info, setInfo] = useState<Info>({ name: "", email: "", address: "", city: "", zip: "", country: "Greece" });
  const [isGift, setIsGift] = useState(false);
  const [giftMessage, setGiftMessage] = useState("");
  const [config, setConfig] = useState<PaymentConfig | null>(null);
  const mode: Mode = config?.mode ?? "loading";
  // "card" means "pay online": Stripe, or the simulated payment in demo mode.
  const [method, setMethod] = useState<Method>("card");
  const [order, setOrder] = useState<ClientOrder | null>(null);
  const [copied, setCopied] = useState(false);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const secretRef = useRef<string | null>(null);
  // What the server priced, and for which inputs. Paying is only possible while
  // `synced` matches the current inputs, so the charge equals what's on screen.
  const [synced, setSynced] = useState<{ key: string; totalCents: number } | null>(null);
  const [intentError, setIntentError] = useState("");
  const [retry, setRetry] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const returning = useRef(false);
  const [placing, setPlacing] = useState(false);
  const [payError, setPayError] = useState("");

  // Mirror the server's priceCart math (lib/orders.ts) so the displayed totals
  // match what's actually charged. Money here is in euros; the server is the
  // source of truth in cents.
  const freeShipOver = commerce.freeShipThresholdCents / 100;
  const flatShip = commerce.shippingFlatCents / 100;
  const shipping = subtotal >= freeShipOver || freeShipCode || subtotal === 0 ? 0 : flatShip;
  const taxableBase = Math.max(0, subtotal - discountAmount);
  const taxRate = commerce.taxRatePct > 0 ? commerce.taxRatePct / 100 : 0;
  const tax =
    taxRate <= 0
      ? 0
      : commerce.taxIncluded
        ? taxableBase - taxableBase / (1 + taxRate)
        : taxableBase * taxRate;
  const localTotal = taxableBase + shipping + (commerce.taxIncluded ? 0 : tax);
  const cart = items.map((it) => ({ id: it.id, variant: it.variant || undefined, qty: it.qty }));

  const orderBody = { cart, discountCode: discount?.code ?? null, contact: info, isGift, giftMessage: isGift ? giftMessage : null };
  const orderKey = JSON.stringify(orderBody);
  const ready = synced?.key === orderKey;
  const total = method === "card" && ready ? synced.totalCents / 100 : localTotal;

  useEffect(() => {
    if (!checkout) return;
    if (returning.current) {
      returning.current = false; // opened by the redirect handler below
      return;
    }
    setStep(0);
    setOrder(null);
    setNotice(null);
    setMethod(config?.mode === "bank" ? "bank" : "card");
    setClientSecret(null);
    secretRef.current = null;
    setSynced(null);
    setIntentError("");
    setPayError("");
    setIsGift(false);
    setGiftMessage("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkout]);

  // Which methods are on offer is decided by the server at runtime.
  useEffect(() => {
    if (!checkout || config) return;
    fetch("/api/checkout/config")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("config"))))
      .catch(() => ({ mode: "bank" }))
      .then((c: PaymentConfig) => {
        setConfig(c);
        if (c.mode === "bank") setMethod("bank");
        if (c.mode === "stripe") {
          getStripePromise(c.publishableKey).catch(() => {
            setConfig({ mode: "bank" }); // script blocked: don't strand the shopper
            setMethod("bank");
          });
        }
      });
  }, [checkout, config]);

  // Create / re-price the PaymentIntent whenever anything about the order
  // changes, so the Payment Element always charges the server's total.
  useEffect(() => {
    if (!checkout || step < 1 || mode !== "stripe" || items.length === 0) return;
    let cancelled = false;
    setIntentError("");
    (async () => {
      try {
        const res = await fetch("/api/checkout/intent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...orderBody, clientSecret: secretRef.current }),
        });
        const data = await res.json();
        if (cancelled) return;
        if (data.ok) {
          secretRef.current = data.clientSecret;
          setClientSecret(data.clientSecret);
          setSynced({ key: orderKey, totalCents: data.totalCents });
        } else if (data.code === "already_paid" && secretRef.current) {
          await finalize(secretRef.current);
        } else {
          setIntentError(data.error || "Could not start the payment. Please try again.");
        }
      } catch {
        if (!cancelled) setIntentError("Could not reach the payment service. Please try again.");
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkout, step > 0, mode, orderKey, retry]);

  // Declared above the early return: the redirect handler runs while closed.
  const onPaid = (o: ClientOrder) => {
    setOrder(o);
    clear();
  };

  // Turn a submitted payment into a confirmation. Returns an error message only
  // when the shopper was NOT charged and may try again.
  const finalize = async (secret: string): Promise<string | null> => {
    try {
      const res = await fetch("/api/checkout/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientSecret: secret }),
      });
      const data = await res.json();
      if (data.ok && data.order) {
        setNotice(null);
        onPaid(data.order);
        return null;
      }
      if (data.code === "not_paid") return data.error;
      if (data.code === "refunded") {
        setNotice({ title: "Payment refunded", body: data.error });
        return null;
      }
      if (data.ok && data.processing) {
        setNotice({ title: "Payment processing", body: "Your bank is still confirming the payment. We'll email your order confirmation as soon as it clears." });
        clear();
        return null;
      }
    } catch {
      /* fall through: the payment went out, the webhook will record it */
    }
    setNotice({ title: "Payment received", body: "We're still confirming your order and will email you shortly. Please don't pay again. If you don't hear from us, contact us and we'll sort it out." });
    clear();
    return null;
  };

  // Back from a redirect-based payment (3-D Secure, Klarna, bank redirects):
  // Stripe appends the client secret to return_url.
  useEffect(() => {
    const url = new URL(window.location.href);
    const secret = url.searchParams.get("payment_intent_client_secret");
    if (!secret) return;
    for (const k of ["payment_intent", "payment_intent_client_secret", "redirect_status"]) url.searchParams.delete(k);
    window.history.replaceState(null, "", url);
    returning.current = true;
    setNotice({ title: "Confirming your payment", body: "One moment, please.", busy: true });
    setCheckout(true);
    finalize(secret).then((err) => {
      if (err) setNotice({ title: "Payment not completed", body: err + " Your bag is still here if you'd like to try again." });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!checkout) return null;

  const set = (k: keyof Info, v: string) => setInfo((s) => ({ ...s, [k]: v }));
  const f = "w-full rounded-lg border border-ink/15 bg-paper px-3 py-2.5 text-[13.5px] text-ink placeholder:text-mute focus:border-gold focus:outline-none";
  const step0Ok = !!(info.name && info.email.includes("@") && info.address && info.city);

  const copyIban = () => {
    try {
      navigator.clipboard.writeText(bank.iban.replace(/\s/g, ""));
    } catch {
      /* ignore */
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  // Fire-and-forget abandoned-cart snapshot when the shopper reaches Payment.
  const captureCart = () => {
    try {
      fetch("/api/cart/capture", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: info.email, cart }),
      }).catch(() => {});
    } catch {
      /* ignore */
    }
  };

  const placeBank = async () => {
    if (placing) return;
    setPlacing(true);
    setPayError("");
    try {
      const res = await fetch("/api/checkout/bank", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: orderKey,
      });
      const data = await res.json();
      if (data.ok) onPaid(data.order);
      else setPayError(data.error || "Could not place order");
    } catch {
      setPayError("Could not place order");
    } finally {
      setPlacing(false);
    }
  };

  const Step = ({ n, label }: { n: number; label: string }) => (
    <div className="flex items-center gap-2">
      <span className={`flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold ${step >= n ? "bg-gold text-white" : "bg-ink/10 text-mute"}`}>{n + 1}</span>
      <span className={`text-[11px] font-medium uppercase tracking-[0.14em] ${step >= n ? "text-ink" : "text-mute"}`}>{label}</span>
    </div>
  );

  const flow: FlowProps = {
    step, setStep, method, setMethod, info, items, subtotal, discount, discountAmount, shipping, tax, total,
    commerce, bank, copied, copyIban, placing, payError, orderKey, onPaid, placeBank, mode,
    testMode: config?.mode === "stripe" && config.testMode,
    isGift, giftMessage, clientSecret, ready, intentError, retryIntent: () => setRetry((n) => n + 1), finalize, lockCheckout,
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-5">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-[2px]" onClick={() => setCheckout(false)}></div>
      <div className="relative flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-paper shadow-2xl">
        <div className="flex items-center justify-between border-b border-ink/10 px-6 py-5">
          <h3 className="font-serif text-[22px] font-medium text-ink">{order ? <span className="whitespace-nowrap">Order confirmed</span> : notice ? notice.title : "Checkout"}</h3>
          <button aria-label="Close checkout" onClick={() => setCheckout(false)} className="rounded-lg p-2 text-mute hover:bg-ink/5 hover:text-ink"><CloseIcon size={18} /></button>
        </div>

        {order ? (
          order.payment === "Awaiting payment" ? (
            <div className="px-7 py-9 text-center">
              <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-full bg-gold/15 text-gold"><BankIcon size={28} /></div>
              <div className="font-serif text-[26px] font-medium text-ink">Almost there{order.customer ? ", " + order.customer.split(" ")[0] : ""}!</div>
              <p className="mx-auto mt-3 max-w-sm text-[13.5px] font-light leading-relaxed text-mute">Order <span className="font-medium text-ink">#{order.number}</span> is reserved. Transfer <span className="font-medium text-ink">{eur(order.totalEur)}</span> to the account below using <span className="font-medium text-ink">#{order.number}</span> as the reference — we ship the moment it clears.</p>
              <div className="mx-auto mt-5 max-w-xs space-y-1.5 rounded-xl border border-ink/12 bg-sand/30 p-4 text-left text-[12.5px] text-ink">
                <div className="flex justify-between gap-3"><span className="text-mute">IBAN</span><span className="font-mono">{bank.iban}</span></div>
                <div className="flex justify-between gap-3"><span className="text-mute">BIC</span><span className="font-mono">{bank.bic}</span></div>
                <div className="flex justify-between gap-3"><span className="text-mute">Reference</span><span className="font-medium">#{order.number}</span></div>
              </div>
              <button onClick={() => setCheckout(false)} className="mt-7 rounded-full bg-ink px-7 py-3 text-[12px] font-medium uppercase tracking-[0.16em] text-paper hover:bg-ink/90">Done</button>
            </div>
          ) : (
            <div className="px-7 py-10 text-center">
              <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-full bg-gold/15 text-gold"><CheckBig /></div>
              <div className="font-serif text-[26px] font-medium text-ink">Thank you{order.customer ? ", " + order.customer.split(" ")[0] : ""}!</div>
              <p className="mx-auto mt-3 max-w-xs text-[13.5px] font-light leading-relaxed text-mute">Your order <span className="font-medium text-ink">#{order.number}</span> is confirmed. We&apos;ve emailed a receipt to <span className="text-ink">{order.email}</span> and will let you know when it ships.</p>
              <button onClick={() => setCheckout(false)} className="mt-7 rounded-full bg-ink px-7 py-3 text-[12px] font-medium uppercase tracking-[0.16em] text-paper hover:bg-ink/90">Continue shopping</button>
            </div>
          )
        ) : notice ? (
          <div className="px-7 py-10 text-center" role="status">
            <p className="mx-auto max-w-sm text-[13.5px] font-light leading-relaxed text-mute">{notice.body}</p>
            {!notice.busy && <button onClick={() => setCheckout(false)} className="mt-7 rounded-full bg-ink px-7 py-3 text-[12px] font-medium uppercase tracking-[0.16em] text-paper hover:bg-ink/90">Close</button>}
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2 border-b border-ink/8 px-6 py-4">
              <Step n={0} label="Details" /><span className="h-px flex-1 bg-ink/10" /><Step n={1} label="Payment" /><span className="h-px flex-1 bg-ink/10" /><Step n={2} label="Review" />
            </div>

            {step === 0 ? (
              <>
                <div className="flex-1 space-y-3 overflow-y-auto px-6 py-6">
                  <input className={f} placeholder="Full name" value={info.name} onChange={(e) => set("name", e.target.value)} />
                  <input className={f} placeholder="Email" value={info.email} onChange={(e) => set("email", e.target.value)} />
                  <input className={f} placeholder="Address" value={info.address} onChange={(e) => set("address", e.target.value)} />
                  <div className="grid grid-cols-2 gap-3">
                    <input className={f} placeholder="City" value={info.city} onChange={(e) => set("city", e.target.value)} />
                    <input className={f} placeholder="Postcode" value={info.zip} onChange={(e) => set("zip", e.target.value)} />
                  </div>
                  <select className={f} value={info.country} onChange={(e) => set("country", e.target.value)}>
                    {Object.keys(COUNTRY_CODE).map((c) => <option key={c}>{c}</option>)}
                  </select>
                  <label className="flex cursor-pointer select-none items-center gap-2.5 pt-1">
                    <input type="checkbox" checked={isGift} onChange={(e) => setIsGift(e.target.checked)} className="h-4 w-4 accent-gold" />
                    <span className="text-[13px] text-ink">This is a gift</span>
                    <span className="text-[11.5px] font-light text-mute">— we&apos;ll hide prices on the slip</span>
                  </label>
                  {isGift && (
                    <textarea
                      className={`${f} resize-none`}
                      rows={3}
                      maxLength={500}
                      placeholder="Gift message (optional) — we'll include it on the packing slip"
                      value={giftMessage}
                      onChange={(e) => setGiftMessage(e.target.value)}
                    />
                  )}
                </div>
                <div className="flex items-center gap-2.5 border-t border-ink/10 px-6 py-4">
                  <button onClick={() => { captureCart(); setStep(1); }} disabled={!step0Ok} className={`ml-auto rounded-lg px-5 py-2.5 text-[12.5px] font-medium text-paper transition-colors ${step0Ok ? "bg-ink hover:bg-ink/90" : "cursor-not-allowed bg-ink/30"}`}>Continue</button>
                </div>
              </>
            ) : (
              // Always wrap in <Elements> so PayArea's useStripe/useElements are
              // safe. stripe=null unless Stripe is on; keyed by clientSecret so
              // the Payment Element mounts with its secret once the intent exists.
              <Elements
                key={clientSecret || "no-cs"}
                stripe={config?.mode === "stripe" ? getStripePromise(config.publishableKey) : null}
                options={clientSecret ? { clientSecret, appearance: elementsAppearance } : undefined}
              >
                <PayArea {...flow} />
              </Elements>
            )}
          </>
        )}
      </div>
    </div>
  );
}

interface FlowProps {
  step: number;
  setStep: (n: number) => void;
  method: Method;
  setMethod: (m: Method) => void;
  info: Info;
  items: ReturnType<typeof useShop>["items"];
  subtotal: number;
  discount: ReturnType<typeof useShop>["discount"];
  discountAmount: number;
  shipping: number;
  tax: number;
  total: number;
  commerce: CommerceSetting;
  bank: BankDetails;
  copied: boolean;
  copyIban: () => void;
  placing: boolean;
  payError: string;
  orderKey: string; // JSON body shared by all the order endpoints
  onPaid: (o: ClientOrder) => void;
  placeBank: () => void;
  mode: Mode;
  testMode: boolean;
  isGift: boolean;
  giftMessage: string;
  clientSecret: string | null;
  ready: boolean;
  intentError: string;
  retryIntent: () => void;
  finalize: (secret: string) => Promise<string | null>;
  lockCheckout: (locked: boolean) => void;
}

// Renders Payment (step 1) + Review (step 2) bodies and their footer. Lives
// inside <Elements> when Stripe is configured so the Pay button can confirm.
function PayArea(p: FlowProps) {
  const stripe = useStripe();
  const elements = useElements();
  const [localErr, setLocalErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState(true);

  // The intent was re-priced server-side: refresh the mounted Element so wallet
  // sheets show the new amount.
  useEffect(() => {
    if (!elements || !p.ready) return;
    let cancelled = false;
    setFresh(false);
    elements.fetchUpdates().finally(() => {
      if (!cancelled) setFresh(true);
    });
    return () => {
      cancelled = true;
    };
  }, [elements, p.ready, p.total]);

  // Nothing may be awaited before confirmPayment: wallet sheets need the click.
  const payCard = async () => {
    if (!stripe || !elements || !p.clientSecret || busy) return;
    setBusy(true);
    setLocalErr("");
    p.lockCheckout(true);
    try {
      const { error, paymentIntent } = await stripe.confirmPayment({
        elements,
        redirect: "if_required",
        confirmParams: { return_url: window.location.href },
      });
      const status = paymentIntent?.status ?? error?.payment_intent?.status;
      if (status === "succeeded" || status === "processing") {
        const err = await p.finalize(p.clientSecret);
        if (err) setLocalErr(err);
      } else {
        setLocalErr(error?.message || "The payment was not completed. Please try again.");
        if (error?.type === "validation_error") p.setStep(1); // show the field
      }
    } catch {
      setLocalErr("Something went wrong. Please try again.");
    } finally {
      p.lockCheckout(false);
      setBusy(false);
    }
  };

  // Offline demo: no Stripe → create a paid test order via /api/checkout/demo.
  const demoMode = p.mode === "demo";
  const payDemo = async () => {
    if (busy) return;
    setBusy(true);
    setLocalErr("");
    try {
      const res = await fetch("/api/checkout/demo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: p.orderKey,
      });
      const data = await res.json();
      if (data.ok) p.onPaid(data.order);
      else setLocalErr(data.error || "Could not create demo order");
    } catch {
      setLocalErr("Could not create demo order");
    } finally {
      setBusy(false);
    }
  };

  const MethodRow = ({ id, icon, title, sub }: { id: Method; icon: React.ReactNode; title: string; sub?: string }) => (
    <button onClick={() => p.setMethod(id)} className={`flex w-full items-center gap-3 rounded-xl border px-4 py-3 text-left transition-colors ${p.method === id ? "border-gold bg-gold/[0.06]" : "border-ink/15 hover:border-ink/30"}`}>
      <span className={p.method === id ? "text-gold" : "text-mute"}>{icon}</span>
      <span className="flex-1"><span className="block text-[13px] font-medium text-ink">{title}</span>{sub && <span className="block text-[11.5px] font-light text-mute">{sub}</span>}</span>
      <span className={`flex h-4 w-4 items-center justify-center rounded-full border ${p.method === id ? "border-gold" : "border-ink/25"}`}>{p.method === id && <span className="h-2 w-2 rounded-full bg-gold" />}</span>
    </button>
  );

  const payLabel = p.method === "bank" ? "Confirm order" : "Pay " + eur(p.total);
  const onPay = p.method === "bank" ? p.placeBank : demoMode ? payDemo : payCard;
  const busyAll = busy || p.placing;
  const cardReady = demoMode || (p.mode === "stripe" && !!stripe && p.ready && fresh);
  const canPay = !busyAll && (p.method === "bank" || cardReady);
  const error = localErr || p.payError || (p.method === "card" ? p.intentError : "");

  return (
    <>
      <div className="flex-1 space-y-3 overflow-y-auto px-6 py-6">
        {/* ── Payment step (kept mounted so the card field survives step 2) ── */}
        <div className={p.step === 1 ? "space-y-3" : "hidden"}>
          {(demoMode || p.testMode) && <div className="rounded-lg bg-sand/40 p-3 text-[11.5px] font-light text-mute">
            {demoMode
              ? "Offline demo — a paid test order is created instantly (no charge, no network). Add Stripe test keys to enable real card & wallet payments."
              : "Test mode — use Stripe test card 4242 4242 4242 4242, any future date & CVC."}
          </div>}
          {/* method picker */}
          <div className="space-y-2.5">
            {p.mode !== "bank" && (
              <MethodRow
                id="card"
                icon={<CardIcon size={20} />}
                title={demoMode ? "Card (demo)" : "Pay online"}
                sub={demoMode ? "Simulated — no real charge" : "Card · Apple Pay · Google Pay"}
              />
            )}
            <MethodRow id="bank" icon={<BankIcon size={20} />} title="Bank transfer / deposit" sub="Pay by IBAN — ships once it clears" />
          </div>
          {p.method === "card" && !demoMode && (
            p.clientSecret ? (
              <div className="space-y-3 pt-1">
                <PaymentElement options={{ layout: "tabs" }} />
                <div className="flex items-center justify-center gap-1.5 text-[11px] font-light text-mute"><LockIcon size={13} className="text-gold" /> Encrypted &amp; secure · we never store card numbers</div>
              </div>
            ) : !p.intentError && (
              <div className="rounded-lg border border-ink/12 bg-sand/30 px-4 py-6 text-center text-[12.5px] font-light text-mute">Loading secure payment…</div>
            )
          )}
          {p.method === "card" && demoMode && (
            <div className="rounded-lg border border-ink/12 bg-sand/30 px-4 py-3 text-[12.5px] font-light leading-relaxed text-mute">
              Demo checkout — clicking <span className="font-medium text-ink">Pay</span> creates a paid test order so you can see the confirmation and find it in the admin. No card is charged.
            </div>
          )}
          {p.method === "bank" && (
            <div className="space-y-2 rounded-xl border border-ink/12 bg-sand/30 p-4">
              <div className="text-[11px] font-medium uppercase tracking-[0.14em] text-mute">Transfer the total to</div>
              <div className="space-y-1.5 text-[13px] text-ink">
                <div className="flex justify-between gap-3"><span className="text-mute">Beneficiary</span><span className="text-right">{p.bank.beneficiary}</span></div>
                <div className="flex justify-between gap-3"><span className="text-mute">Bank</span><span>{p.bank.bank}</span></div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-mute">IBAN</span>
                  <button onClick={p.copyIban} className="flex items-center gap-1.5 font-mono text-[12.5px] text-ink hover:text-gold">{p.bank.iban} <CopyIcon size={13} />{p.copied && <span className="text-[10px] not-italic text-gold">copied</span>}</button>
                </div>
                <div className="flex justify-between gap-3"><span className="text-mute">BIC</span><span className="font-mono">{p.bank.bic}</span></div>
              </div>
              <p className="pt-1 text-[11.5px] font-light leading-relaxed text-mute">{p.bank.note}</p>
            </div>
          )}
        </div>

        {/* ── Review step ── */}
        {p.step === 2 && (
          <>
            <div className="divide-y divide-ink/8">
              {p.items.map((it) => (
                <div key={it.key} className="flex items-center gap-3 py-2.5">
                  <ArtBox art={it.art} box="h-12 w-12" scale="scale-[0.36]" />
                  <div className="min-w-0 flex-1"><div className="truncate text-[13px] font-medium text-ink">{it.name}</div><div className="text-[11.5px] text-mute">{it.variant ? it.variant + " · " : ""}Qty {it.qty}</div></div>
                  <span className="text-[12.5px] text-ink">{eur(it.price * it.qty)}</span>
                </div>
              ))}
            </div>
            <div className="mt-3"><DiscountField /></div>
            <div className="mt-3 space-y-1 border-t border-ink/10 pt-3 text-[13px]">
              <div className="flex justify-between text-mute"><span>Subtotal</span><span>{eur(p.subtotal)}</span></div>
              {p.discount && p.discountAmount > 0 && <div className="flex justify-between text-gold"><span className="whitespace-nowrap">Discount ({p.discount.code})</span><span>−{eur(p.discountAmount)}</span></div>}
              <div className="flex justify-between text-mute"><span>Shipping</span><span>{p.shipping === 0 ? "Free" : eur(p.shipping)}</span></div>
              {p.commerce.taxRatePct > 0 && (
                <div className="flex justify-between text-mute"><span className="whitespace-nowrap">Tax (VAT {p.commerce.taxRatePct}%{p.commerce.taxIncluded ? ", incl." : ""})</span><span>{eur(p.tax)}</span></div>
              )}
              <div className="flex justify-between pt-1 font-semibold text-ink"><span>Total</span><span>{eur(p.total)}</span></div>
            </div>
            <div className="mt-3 flex items-center justify-between rounded-lg bg-sand/40 px-3 py-2.5 text-[12.5px]">
              <span className="whitespace-nowrap text-mute">Paying with</span>
              <span className="flex items-center gap-1.5 whitespace-nowrap font-medium text-ink">{p.method === "card" ? <CardIcon size={15} className="text-mute" /> : <BankIcon size={15} className="text-mute" />}{p.method === "card" ? (demoMode ? "Card (demo)" : "Online payment") : "Bank transfer"}</span>
            </div>
            <div className="mt-2 text-[12px] font-light text-mute">Shipping to {p.info.name}, {p.info.address}, {p.info.city} {p.info.zip}, {p.info.country}.</div>
            {p.isGift && (
              <div className="mt-2 rounded-lg bg-gold/[0.08] px-3 py-2 text-[12px] text-ink">
                <span className="font-medium text-gold">Gift</span> — prices hidden on the packing slip{p.giftMessage ? <>. Message: <span className="italic">“{p.giftMessage}”</span></> : ""}
              </div>
            )}
          </>
        )}

        {error && (
          <div role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-600">
            {error}
            {error === p.intentError && <button onClick={p.retryIntent} className="ml-2 font-medium underline">Try again</button>}
          </div>
        )}
      </div>

      <div className="flex items-center gap-2.5 border-t border-ink/10 px-6 py-4">
        <button disabled={busyAll} onClick={() => p.setStep(p.step - 1)} className="rounded-lg border border-ink/15 px-4 py-2.5 text-[12.5px] font-medium text-ink/80 hover:bg-ink/[0.04]">Back</button>
        {p.step === 1 && <button onClick={() => p.setStep(2)} className="ml-auto rounded-lg bg-ink px-5 py-2.5 text-[12.5px] font-medium text-paper transition-colors hover:bg-ink/90">Continue</button>}
        {p.step === 2 && (
          <button onClick={onPay} disabled={!canPay} className={`ml-auto rounded-lg bg-gold px-6 py-2.5 text-[12.5px] font-medium uppercase tracking-[0.14em] text-white hover:bg-gold/90 ${canPay ? "" : "opacity-60"}`}>
            {busyAll ? "Processing…" : payLabel}
          </button>
        )}
      </div>
    </>
  );
}
