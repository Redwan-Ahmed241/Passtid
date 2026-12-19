/**
 * Stripe Checkout, talking to Stripe's REST API directly (no SDK).
 *
 * The plan, service and user go into the Checkout Session's metadata. When the customer comes back,
 * and again when Stripe's webhook fires, the payment is checked (paid, right user, right amount)
 * before anything is activated; activation is idempotent, so doing it twice is harmless.
 *
 * Without STRIPE_SECRET_KEY the flow runs in demo mode and nobody is charged. Demo mode only exists
 * outside production: a production deployment without a key refuses to take orders.
 *
 * A deployed site takes real money only. Stripe's test mode accepts made-up card numbers, so there
 * a test key, a test checkout session and a test webhook event are all refused.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { chargeCents, expectedCents, perPersonCents, planFor, quotedCents, type Groups } from "@/lib/plans";
import { MAX_PERSONS } from "@/lib/types";
import type { PlanId, SystemId } from "@/lib/types";
import { ApiError } from "./errors";

const STRIPE_API = (process.env.STRIPE_API_BASE || "https://api.stripe.com").replace(/\/$/, "");

export const isDemoPayments = () => !process.env.STRIPE_SECRET_KEY && process.env.NODE_ENV !== "production";

const DEMO_PREFIX = "demo_";

/** True on any production build, previews included: they share the live database. */
const liveOnly = () => process.env.NODE_ENV === "production";

/** SQL LIKE pattern for the checkout sessions that count as paid for. */
export const paidSessionPattern = () => (liveOnly() ? String.raw`cs\_live\_%` : "%");

async function stripe<T>(path: string, init: { method?: string; form?: URLSearchParams } = {}): Promise<T> {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new ApiError(503, "payments_unavailable", "Payments are not available yet.");
  if (liveOnly() && !/^(sk|rk)_live_/.test(key)) {
    console.error("STRIPE_SECRET_KEY is not a live key; payments are switched off until it is.");
    throw new ApiError(503, "payments_unavailable", "Payments are not available yet.");
  }
  let res: Response;
  try {
    res = await fetch(`${STRIPE_API}${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        ...(init.form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      body: init.form,
      cache: "no-store",
      signal: AbortSignal.timeout(10_000), // a stalled provider must not hold the request open
    });
  } catch {
    throw new ApiError(502, "payments_unreachable", "Can't reach the payment provider. Try again in a moment.");
  }
  if (!res.ok) {
    console.error("Stripe error", res.status, await res.text().catch(() => ""));
    throw new ApiError(502, "payments_failed", "The payment provider refused the request. Try again.");
  }
  return (await res.json()) as T;
}

export interface CheckoutIntent {
  userId: string;
  email: string;
  system: SystemId;
  plan: PlanId;
  /** Slot the auto-book plan was bought for, if one was open at the time. */
  slot: string | null;
  /** How many groups of five this payment is for. */
  groups?: Groups;
  /** A top-up: one more group of alerts, or more people on a plan already bought. */
  extra?: boolean;
  /** Automatic booking is paid per person: how many people this payment covers. */
  people?: number;
}

const PRODUCT_NAME: Record<PlanId, string> = {
  notify: "Passtid: Telegram slot alerts",
  autobook: "Passtid: automatic booking",
};

/** Start a payment and return the URL to send the browser to. */
export async function createCheckout(intent: CheckoutIntent, origin: string): Promise<{ url: string; demo: boolean }> {
  const plan = planFor(intent.plan);
  const groups: Groups = intent.groups === 2 ? 2 : 1;
  // A top-up buys one more group, whatever the size of the party.
  const people = intent.people;
  if (intent.plan === "autobook" && !(Number.isInteger(people) && people! >= 1 && people! <= MAX_PERSONS)) {
    throw new ApiError(422, "invalid_people", `Choose between 1 and ${MAX_PERSONS} people.`);
  }
  const amountCents = intent.plan === "autobook" ? perPersonCents(plan, people!) : chargeCents(plan, groups, !!intent.extra);
  const name = PRODUCT_NAME[intent.plan] +
    (intent.plan === "autobook" ? ` (${intent.extra ? `${people} more ` : ""}${people === 1 ? "person" : "people"})` : intent.extra ? " (5 more people)" : groups === 2 ? " (6 to 10 people)" : "");
  // The plan travels with the customer, so coming back never switches them to the other one.
  const back = `${origin}/booking?system=${intent.system}&plan=${intent.plan}`;

  if (isDemoPayments()) {
    const id = `${DEMO_PREFIX}${randomUUID()}`;
    const meta = Buffer.from(JSON.stringify({ ...intent, amountCents }), "utf8").toString("base64url");
    return { url: `${back}&checkout=success&session_id=${id}.${meta}`, demo: true };
  }

  const form = new URLSearchParams({
    mode: plan.interval ? "subscription" : "payment",
    success_url: `${back}&checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${back}&checkout=cancel`,
    client_reference_id: intent.userId,
    customer_email: intent.email,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": plan.currency,
    "line_items[0][price_data][unit_amount]": String(amountCents),
    "line_items[0][price_data][product_data][name]": name,
    "metadata[groups]": String(groups),
    "metadata[amount_cents]": String(amountCents),
    "metadata[people]": intent.plan === "autobook" ? String(people) : "",
    "metadata[extra]": intent.extra ? "1" : "",
    "metadata[user_id]": intent.userId,
    "metadata[system]": intent.system,
    "metadata[plan]": intent.plan,
    "metadata[slot]": intent.slot ?? "",
  });
  if (plan.interval) form.set("line_items[0][price_data][recurring][interval]", plan.interval);
  const session = await stripe<{ url?: string }>("/v1/checkout/sessions", { method: "POST", form });
  if (!session.url) throw new ApiError(502, "payments_failed", "The payment provider did not return a checkout page.");
  return { url: session.url, demo: false };
}

export interface PaidSession extends CheckoutIntent {
  /** The id that identifies this payment, so a page reload never starts a second booking. */
  sessionId: string;
  /** Stripe subscription behind the monthly alerts plan, so cancelling it can switch the alerts off. */
  subscriptionId?: string | null;
}

interface StripeSession {
  id: string;
  /** False for a payment made in test mode, with no real money. */
  livemode?: boolean;
  subscription?: string | null;
  payment_status: string;
  amount_total: number | null;
  currency: string | null;
  customer_email: string | null;
  metadata: Record<string, string> | null;
}

const invalid = () => new ApiError(402, "payment_not_confirmed", "We could not confirm that payment.");

/** A Checkout Session counts only if it is paid, for a known plan, at the current price. */
function paidFromSession(s: StripeSession, expectedUserId: string | null): PaidSession {
  if (liveOnly() && s.livemode !== true) throw invalid();
  const m = s.metadata ?? {};
  const plan = m.plan === "notify" || m.plan === "autobook" ? m.plan : null;
  const system = m.system === "passport" || m.system === "coordination_number" ? m.system : null;
  if (s.payment_status !== "paid" || !m.user_id || !plan || !system) throw invalid();
  if (expectedUserId && m.user_id !== expectedUserId) throw invalid();
  // The metadata was written by this server, so it says what the customer was asked to pay.
  const groups: Groups = m.groups === "2" ? 2 : 1;
  const extra = m.extra === "1";
  // Automatic booking sessions opened before it was priced per person carry no `people`; they keep the old rules.
  const people = plan === "autobook" && m.people ? Number(m.people) : undefined;
  if (plan === "autobook" && m.people && !(Number.isInteger(people) && people! >= 1 && people! <= MAX_PERSONS)) throw invalid();
  // The price quoted when the session was opened, so a price change never strands a customer who paid at the old one.
  // Only this server can create a session with this key, so the metadata is ours; sessions without it use today's price.
  const expected = expectedCents(planFor(plan), { quoted: quotedCents(m.amount_cents), people, groups, extra });
  if (s.amount_total !== expected || s.currency !== "gbp") throw invalid();
  return { sessionId: s.id, userId: m.user_id, email: s.customer_email ?? "", system, plan, groups, extra, people, slot: m.slot || null, subscriptionId: s.subscription ?? null };
}

/** Check that a returned session really was paid by this user, for this plan, at the current price. */
export async function verifyCheckout(sessionParam: string, userId: string): Promise<PaidSession> {
  if (isDemoPayments()) {
    const [id, meta] = sessionParam.split(".");
    if (!id?.startsWith(DEMO_PREFIX) || !meta) throw invalid();
    try {
      const data = JSON.parse(Buffer.from(meta, "base64url").toString("utf8")) as CheckoutIntent & { amountCents: number };
      if (data.userId !== userId) throw invalid();
      return { ...data, sessionId: id };
    } catch (err) {
      throw err instanceof ApiError ? err : invalid();
    }
  }

  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionParam)) throw invalid();
  return paidFromSession(await stripe<StripeSession>(`/v1/checkout/sessions/${sessionParam}`), userId);
}

export interface WebhookOutcome {
  /** A newly paid checkout session to fulfil. */
  paid: PaidSession | null;
  /** A subscription Stripe says has ended (cancelled by the customer or after failed renewals). */
  endedSubscription: string | null;
}

/**
 * Verify a webhook from Stripe (signature over the raw body, 5 minute tolerance) and say what it
 * means for us. Events we do not act on come back empty.
 */
export function readWebhook(rawBody: string, signatureHeader: string | null): WebhookOutcome {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new ApiError(503, "webhook_unavailable", "Webhooks are not configured.");
  const parts = Object.fromEntries((signatureHeader ?? "").split(",").map((kv) => kv.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!parts.t || !parts.v1 || !Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) {
    throw new ApiError(400, "bad_signature", "Invalid webhook signature.");
  }
  const expected = Buffer.from(createHmac("sha256", secret).update(`${parts.t}.${rawBody}`).digest("hex"));
  const given = Buffer.from(parts.v1);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    throw new ApiError(400, "bad_signature", "Invalid webhook signature.");
  }
  const event = JSON.parse(rawBody) as { type?: string; livemode?: boolean; data?: { object?: StripeSession } };
  const object = event.data?.object;
  // Test events are acknowledged and ignored, so Stripe does not keep retrying them.
  if (!object || (liveOnly() && event.livemode !== true)) return { paid: null, endedSubscription: null };
  if (event.type === "customer.subscription.deleted") return { paid: null, endedSubscription: object.id };
  if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.async_payment_succeeded") {
    return { paid: null, endedSubscription: null };
  }
  return { paid: paidFromSession(object, null), endedSubscription: null };
}
