/**
 * Shared contract between the UI and the route handlers in src/app/api/v1.
 */

/** The two services one user can hold: passports / ID cards, and coordination numbers. */
export type SystemId = "passport" | "coordination_number";

export const SYSTEMS: readonly SystemId[] = ["passport", "coordination_number"] as const;

export interface SystemInfo {
  id: SystemId;
  name: string;
  short: string;
  /** How many weeks ahead the scanner looks before it stops. */
  scanWeeks: number;
  /** Whether the upstream site publishes its own "N free" count per slot. */
  showsFreeCount: boolean;
  /** Which identifier each person must supply for this service. */
  identifier: "personalNumber" | "phone";
}

export const SYSTEM_INFO: Record<SystemId, SystemInfo> = {
  passport: {
    id: "passport",
    name: "Passport / National ID",
    short: "Passport / ID",
    scanWeeks: 12,
    showsFreeCount: false,
    identifier: "personalNumber",
  },
  coordination_number: {
    id: "coordination_number",
    name: "Coordination number",
    short: "Coordination number",
    scanWeeks: 8,
    showsFreeCount: true,
    identifier: "phone",
  },
};

export function isSystemId(value: unknown): value is SystemId {
  return value === "passport" || value === "coordination_number";
}

/* ----------------------------- auth ----------------------------- */

export interface User {
  id: string;
  email: string;
  /** Set only for administrators. The role lives in the backend; nothing in the UI offers it. */
  admin?: boolean;
}

/* ------------------------- booking window ------------------------ */

/** A clock boundary. "SOD" = start of day (00:00), "EOD" = end of day (24:00). */
export type ClockValue = string;

export interface TimeRange {
  start: ClockValue;
  end: ClockValue;
}

/**
 * One date range with its own optional time ranges.
 *  - from + to : both dates count
 *  - from only : that date onwards
 *  - to only   : from now until that date
 *  - from = to : that single day
 * No time ranges means any time of day on those dates.
 */
export interface DateRange {
  id: string;
  /** Inclusive, YYYY-MM-DD, embassy local date, or null for "from now". */
  from: string | null;
  /** Inclusive, YYYY-MM-DD, or null for "no end". */
  to: string | null;
  times: TimeRange[];
}

export interface BookingWindow {
  /** A slot matches if it falls inside ANY range. */
  ranges: DateRange[];
  /** Ignore the window and take the first slot that appears. */
  emergency: boolean;
}

/* --------------------------- applicants -------------------------- */

export interface Person {
  firstName: string;
  lastName: string;
  /** Passport / ID service only. Not the same thing as a phone number. */
  personalNumber: string;
  /** Coordination number service only. */
  phone: string;
}

export const MAX_PERSONS = 10;

/** Everything needed to submit a booking for one service. */
export interface BookingRequest {
  persons: Person[];
  /** One contact email for the whole submission. */
  email: string;
  window: BookingWindow;
}

/** What has been paid for compared with the party on a request. */
export interface PartyStatus {
  /** The live plan that covers fewer than ten people, if one limits this party. */
  limit: PlanId | null;
  /** How many people the live automatic booking covers, if there is one. */
  paid: number | null;
  /** Automatic booking was paid for fewer people than are saved, so the bot is waiting. */
  held: boolean;
  /** Where the automatic booking already paid for stands; null = none, so it can be bought. */
  autobook: AutobookState | null;
}

/**
 * - pending / booked: there is a booking (one whose date has passed still counts until it is cancelled)
 * - held: paid for fewer people than are saved
 * - watching: the bot is looking for a time
 * - attention: the bot stopped and a person has to look at it
 */
export type AutobookState = "pending" | "booked" | "held" | "watching" | "attention";

export interface RequestResponse extends Partial<PartyStatus> {
  request: BookingRequest;
  updatedAt: string | null;
  /** True when persons and email are complete, so a booking can be started. */
  complete: boolean;
}

/* ------------------------- bookings & slots ---------------------- */

export type BookingStatus = "pending" | "booked" | "released";

/** Written by this site and by the Python bots; see lib/release.ts for what each one means to people. */
export type ReleaseReason = "failed" | "cancelled" | "timed_out" | "slot_gone" | "details_rejected" | "superseded" | "rehearsal";

export interface Booking {
  id: string;
  system: SystemId;
  /** Embassy-local ISO date-time without offset, e.g. 2026-10-23T09:30 */
  slot: string;
  status: BookingStatus;
  reason: ReleaseReason | null;
  /** Booking number from the upstream site once booked. */
  reference: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Slot {
  /** Embassy-local ISO date-time without offset, e.g. 2026-10-23T09:30 */
  slot: string;
  /** The upstream site's own free-seat label. Never merged into `queued`. */
  freeOnSite: number | null;
  /** Counted queue entries on this exact slot (pending + booked, fresh < 15 min). */
  queued: number;
  /** The caller's own active entry on this slot, if any. */
  mine: { bookingId: string; status: Exclude<BookingStatus, "released">; reference: string | null; autobook: boolean } | null;
}

export interface SlotsResponse {
  system: SystemId;
  timezone: string;
  /** Embassy-local "today", YYYY-MM-DD. */
  today: string;
  /** Last date the scanner looked at, YYYY-MM-DD. */
  scannedUntil: string;
  scanWeeks: number;
  generatedAt: string;
  slots: Slot[];
  /** The caller's newest pending or booked booking, independent of the current slots table. */
  myBooking: {
    bookingId: string;
    /** Embassy-local ISO date-time, e.g. 2026-10-23T09:30 */
    slot: string;
    status: Exclude<BookingStatus, "released">;
    reference: string | null;
    autobook: boolean;
  } | null;
}

/* ------------------------- support tickets ----------------------- */

export type TicketStatus = "open" | "resolved";

export const TICKET_CATEGORIES = ["booking", "payment", "account", "other"] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

export const MAX_TICKET_MESSAGE = 2000;

/** A problem a user reported. The token is what they quote when they talk to support. */
export interface Ticket {
  /** e.g. PT-4F2K9Q */
  token: string;
  email: string;
  category: TicketCategory;
  /** The service the user was booking when they reported it, if any. */
  system: SystemId | null;
  message: string;
  status: TicketStatus;
  /** The administrator's answer, shown to the user. */
  reply: string | null;
  createdAt: string;
  updatedAt: string;
}

/* --------------------------- feedback ---------------------------- */

export const MAX_FEEDBACK_MESSAGE = 600;
export const MAX_FEEDBACK_NAME = 40;
export const FEEDBACK_STATUSES = ["waiting", "published", "hidden"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

export interface FeedbackInput {
  rating: number;
  message: string;
  /** Shown beside the feedback if it is published. */
  name: string;
  /** The customer agrees to it being shown on the website. */
  allowPublic: boolean;
}

export interface Feedback extends FeedbackInput {
  status: FeedbackStatus;
  updatedAt: string;
}

export interface MyFeedbackResponse {
  /** Only customers who have paid for a plan may leave feedback. */
  eligible: boolean;
  feedback: Feedback | null;
}

/** What visitors see: nothing that identifies the account. */
export type PublicFeedback = Pick<Feedback, "rating" | "message" | "name" | "updatedAt">;

export interface AdminFeedback extends Feedback {
  clientId: string;
  email: string;
}

/* --------------------------- site texts -------------------------- */

/**
 * Texts an administrator has changed, per language. Keys are paths into the built-in copy:
 * "t.<key>" (interface strings), "c.<path>" (page content), "l.<path>" (privacy and terms).
 */
export type TextOverrides = Record<"en" | "sv", Record<string, string>>;

/* ------------------------------ admin ---------------------------- */

/** One account with everything it has saved, as the admin panel shows it. */
export interface AdminCustomer {
  clientId: string;
  email: string;
  requests: Partial<Record<SystemId, RequestResponse>>;
  bookings: Booking[];
}

/** A payment an administrator has to act on. */
export interface PaymentIssue {
  /** The Stripe checkout session: finds the payment in Stripe, and names it when settling it here. */
  sessionId: string;
  email: string;
  system: SystemId;
  plan: PlanId;
  kind: "held" | "unneeded_topup" | "refunded_topup" | "orphan_topup" | "duplicate" | "needs_attention";
  /** What the bot or the embassy site said, where the bot gave up. */
  detail: string | null;
  /** The Stripe subscription to look for, where there is one. */
  subscriptionId: string | null;
  createdAt: string;
}

export interface AdminOverview {
  paymentIssues: PaymentIssue[];
  customers: AdminCustomer[];
  tickets: Ticket[];
  feedback: AdminFeedback[];
}

export interface AdminBookingPatch {
  status: BookingStatus;
  /** Required when status is "booked". */
  reference?: string | null;
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}

/* ------------------------------ payments ------------------------------ */

/** What a customer can buy. "notify" = Telegram alerts only; "autobook" = the bot books the slot for them. */
export type PlanId = "notify" | "autobook";

export const PLAN_IDS: readonly PlanId[] = ["notify", "autobook"] as const;

export function isPlanId(value: unknown): value is PlanId {
  return value === "notify" || value === "autobook";
}

export interface Plan {
  id: PlanId;
  /** Price in pence. Set on the server, so the UI never hard-codes it. */
  amountCents: number;
  currency: "gbp";
  /** "month" = billed every month until cancelled; null = a single payment. */
  interval: "month" | null;
}

export interface PlansResponse {
  plans: Plan[];
  /** True when no Stripe key is configured, so checkout is simulated and nobody is charged. */
  demo: boolean;
}

export interface CheckoutResponse {
  /** Where to send the browser: Stripe Checkout, or straight back to the console in demo mode. */
  url: string;
  demo: boolean;
}

export interface PhoneResponse {
  /** Stored E.164 value, or null when cleared. */
  phone: string | null;
}

/** Telegram alerts for one service, active once the notification plan is paid. */
export interface AlertSubscription {
  id: string;
  system: SystemId;
  /** Deep link that connects this account to the Telegram bot, when the bot username is configured. */
  telegramUrl: string | null;
  /** True once a Telegram chat is connected, so there is nothing left for the customer to do. */
  linked?: boolean;
}

export interface AlertsResponse {
  alerts: AlertSubscription[];
}

export interface ConfirmResponse {
  /** True for a second payment that only raises the number of people from five to ten. */
  extra?: boolean;
  /** Automatic booking was paid, but more people are saved than the payment covers. */
  held?: boolean;
  /** Automatic booking was already paid for, so this payment bought nothing and is to be refunded. */
  duplicate?: boolean;
  /** Automatic booking: how many people the payment covers. */
  people?: number;
  plan: PlanId;
  system: SystemId;
  /** Set for the auto-book plan: the booking that was started. */
  booking: Booking | null;
  /** Set for the notification plan. */
  alert: AlertSubscription | null;
  /** Auto-book was paid but no slot fits yet: the bot keeps watching and books when one opens. */
  watching: boolean;
}
