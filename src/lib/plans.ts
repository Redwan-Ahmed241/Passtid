import type { Plan, PlanId } from "./types";

/**
 * Plan prices in pence. Alerts are £4 a month, automatic booking is £12.87 once. Both are
 * overridable without a code change: PLAN_NOTIFY_CENTS and PLAN_AUTOBOOK_CENTS (the names
 * keep "CENTS" for compatibility; the unit is pence).
 */
export const DEFAULTS: Record<PlanId, number> = { notify: 400, autobook: 1287 };
const ENV_KEYS: Record<PlanId, string> = { notify: "PLAN_NOTIFY_CENTS", autobook: "PLAN_AUTOBOOK_CENTS" };
const INTERVALS: Record<PlanId, Plan["interval"]> = { notify: "month", autobook: null };

export function planFor(id: PlanId): Plan {
  const raw = Number(process.env[ENV_KEYS[id]]);
  // Stripe's minimum charge is 30p; anything outside a sane range falls back to the default.
  const amountCents = Number.isInteger(raw) && raw >= 50 && raw <= 100_000 ? raw : DEFAULTS[id];
  return { id, amountCents, currency: "gbp", interval: INTERVALS[id] };
}

/** One alerts price covers this many people. A larger party (up to MAX_PERSONS) pays it twice. */
export const GROUP_SIZE = 5;
export type Groups = 1 | 2;
export const groupsFor = (people: number): Groups => (people > GROUP_SIZE ? 2 : 1);

/** Automatic booking is priced per person: the price once for every person the payment covers. */
export const perPersonCents = (plan: Pick<Plan, "amountCents">, people: number): number => plan.amountCents * people;

/** Alerts: what one checkout costs, the price once per group of five, or once for a top-up. */
export const chargeCents = (plan: Pick<Plan, "amountCents">, groups: Groups, extra: boolean): number =>
  plan.amountCents * (extra ? 1 : groups);

/** What a paid session must have cost: the amount quoted when it was opened, else today's price for what it bought. */
export function expectedCents(
  plan: Pick<Plan, "amountCents">,
  bought: { quoted: number | null; people?: number; groups: Groups; extra: boolean },
): number {
  return bought.quoted ?? (bought.people ? perPersonCents(plan, bought.people) : chargeCents(plan, bought.groups, bought.extra));
}

/** The amount quoted when a session was created, if it is a sane one. A price change never strands a session opened before it. */
export function quotedCents(raw: unknown): number | null {
  const n = Number(raw);
  return typeof raw === "string" && Number.isInteger(n) && n >= 50 && n <= 200_000 ? n : null;
}

/** "£4", or "£4/mo" when the plan renews and a localised suffix is given. */
export function formatPrice(plan: Pick<Plan, "amountCents"> & { interval?: Plan["interval"] }, perMonth?: string): string {
  const pounds = plan.amountCents / 100;
  const amount = `£${Number.isInteger(pounds) ? pounds : pounds.toFixed(2)}`;
  return plan.interval === "month" && perMonth ? `${amount}${perMonth}` : amount;
}
