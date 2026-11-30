/**
 * Everything the API reads and writes in Postgres: booking requests, slots, queue entries,
 * paid plans and Telegram alert links. Implements the contract in src/lib/types.ts.
 *
 * Slots are not invented here. The Python booking bots write what they see on the embassy sites
 * straight into the slots table; until they do, the console shows no open slots.
 */
import { randomBytes } from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";
import {
  SYSTEM_INFO,
  type AlertSubscription,
  type Booking,
  type BookingRequest,
  type BookingStatus,
  type ConfirmResponse,
  type PartyStatus,
  type PlanId,
  MAX_PERSONS,
  type ReleaseReason,
  type RequestResponse,
  type Slot,
  type SlotsResponse,
  type SystemId,
} from "@/lib/types";
import { isComplete } from "@/lib/applicants";
import { defaultRequest } from "@/lib/defaults";
import { EMBASSY_TZ, addDays, embassyClock, embassyToday } from "@/lib/time";
import { isUniqueViolation, query, transaction } from "./db";
import { ApiError } from "./errors";
import { paidSessionPattern } from "./payments";
import { GROUP_SIZE, type Groups } from "@/lib/plans";

export { ApiError };

/** A pending entry with no progress for this long stops counting and is released. */
export const STALE_AFTER_MS = 15 * 60 * 1000;

interface BookingRow {
  id: string;
  user_id: string;
  system: SystemId;
  slot: string;
  status: BookingStatus;
  reason: ReleaseReason | null;
  reference: string | null;
  created_at: Date;
  updated_at: Date;
}

const toBooking = (r: BookingRow): Booking => ({
  id: r.id,
  system: r.system,
  slot: r.slot,
  status: r.status,
  reason: r.reason,
  reference: r.reference,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

const BOOKING_COLUMNS = "id, user_id, system, slot, status, reason, reference, created_at, updated_at";

/** Pending entries with no progress stop holding their slot. Called before every read of the queue. */
async function releaseStale() {
  await transaction(async (client) => {
    const stale = await client.query<{ id: string; system: SystemId }>(
      `update bookings set status = 'released', reason = 'timed_out', updated_at = now()
       where status = 'pending' and heartbeat < now() - ($1 || ' milliseconds')::interval
       returning id, system`,
      [String(STALE_AFTER_MS)],
    );
    if (stale.rows.length === 0) return;

    for (const b of stale.rows) {
      await client.query(
        `update payments
            set result = jsonb_set(jsonb_set(result, '{watching}', 'true'::jsonb), '{booking}', 'null'::jsonb)
          where result->'booking'->>'id' = $1`,
        [b.id],
      );
    }

    const systems = [...new Set(stale.rows.map((r) => r.system))];
    for (const sys of systems) {
      await client.query("select pg_notify('match_needed', $1)", [sys]);
    }
  });
}

/* ------------------------------ slots ------------------------------ */

export async function listSlots(system: SystemId, userId: string): Promise<SlotsResponse> {
  await releaseStale();
  const nowDate = new Date();
  const today = embassyToday(nowDate);
  const info = SYSTEM_INFO[system];
  const earliest = `${today}T${embassyClock(nowDate)}`;

  const rows = await query<{ slot: string; free_on_site: number | null; queued: string; mine_id: string | null; mine_status: string | null; mine_ref: string | null; mine_autobook: boolean }>(
    `select s.slot, s.free_on_site,
            (select count(*) from bookings b where b.system = s.system and b.slot = s.slot and b.status in ('pending', 'booked')) as queued,
            m.id as mine_id, m.status as mine_status, m.reference as mine_ref,
            exists (
              select 1 from payments p
               where p.user_id = m.user_id and p.system = m.system and p.plan = 'autobook'
            ) as mine_autobook
       from slots s
       left join bookings m on m.system = s.system and m.slot = s.slot and m.user_id = $2 and m.status in ('pending', 'booked')
      where s.system = $1 and s.slot > $3
      order by s.slot`,
    [system, userId, earliest],
  );

  const slots: Slot[] = rows.map((r) => ({
    slot: r.slot,
    freeOnSite: info.showsFreeCount ? r.free_on_site : null,
    queued: Number(r.queued),
    mine: r.mine_id ? { bookingId: r.mine_id, status: r.mine_status as "pending" | "booked", reference: r.mine_ref, autobook: r.mine_autobook } : null,
  }));

  const [myBookingRow] = await query<{ id: string; slot: string; status: string; reference: string | null; autobook: boolean }>(
    `select b.id, b.slot, b.status, b.reference,
            exists (
              select 1 from payments p
               where p.user_id = b.user_id and p.system = b.system and p.plan = 'autobook'
            ) as autobook
       from bookings b
      where b.user_id = $2 and b.system = $1 and b.status in ('pending', 'booked')
      order by b.updated_at desc, b.created_at desc
      limit 1`,
    [system, userId],
  );
  const myBooking = myBookingRow
    ? {
        bookingId: myBookingRow.id,
        slot: myBookingRow.slot,
        status: myBookingRow.status as "pending" | "booked",
        reference: myBookingRow.reference,
        autobook: myBookingRow.autobook,
      }
    : null;

  return {
    system,
    timezone: EMBASSY_TZ,
    today,
    scannedUntil: addDays(today, info.scanWeeks * 7 - 1),
    scanWeeks: info.scanWeeks,
    generatedAt: nowDate.toISOString(),
    slots,
    myBooking,
  };
}

/* ---------------------------- bookings ----------------------------- */

export async function createBooking(system: SystemId, slot: string, userId: string): Promise<Booking> {
  await releaseStale();
  try {
    return await transaction(async (client) => {
      await lockParty(client, userId, system);
      const run = runOn(client);

      const [saved] = await run<{ request: BookingRequest }>("select request from booking_requests where user_id = $1 and system = $2", [userId, system]);
      if (!saved || !isComplete(system, saved.request)) {
        throw new ApiError(422, "incomplete_details", "Complete the people and email details for this service before booking.");
      }
      // A queued booking is what the bot acts on, so only a paid automatic-booking plan may create one.
      const groups = await boughtGroups(userId, system, "autobook", run);
      if (!groups) throw new ApiError(402, "payment_required", "Buy automatic booking for this service before booking.");
      // This would use that payment again, whether or not it was still live.
      if (saved.request.persons.length > GROUP_SIZE && groups !== 2) throw groupRequired("autobook");
      const [exists] = await run<{ one: number }>("select 1 as one from slots where system = $1 and slot = $2", [system, slot]);
      if (!exists) throw new ApiError(404, "slot_not_found", "That slot is no longer offered by the site.");

      const [active] = await run<{ status: BookingStatus }>(
        "select status from bookings where user_id = $1 and system = $2 and status in ('pending', 'booked')",
        [userId, system],
      );
      if (active) {
        throw new ApiError(
          409,
          "active_booking_exists",
          active.status === "booked"
            ? "You already hold an appointment on this system. Cancel it before booking another."
            : "A booking for this system is already in progress.",
        );
      }
      const [row] = await run<BookingRow>(
        `insert into bookings (user_id, system, slot, status) values ($1, $2, $3, 'pending') returning ${BOOKING_COLUMNS}`,
        [userId, system, slot],
      );
      return toBooking(row);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new ApiError(409, "active_booking_exists", "A booking for this system is already in progress.");
    throw err;
  }
}

/** Reading a pending booking counts as progress, which refreshes its heartbeat. */
export async function getBooking(id: string, userId: string): Promise<Booking> {
  assertBookingId(id);
  await releaseStale();
  const [row] = await query<BookingRow>(
    `update bookings set heartbeat = case when status = 'pending' then now() else heartbeat end
      where id = $1::uuid and user_id = $2 returning ${BOOKING_COLUMNS}`,
    [id, userId],
  );
  if (!row) throw new ApiError(404, "booking_not_found", "No such booking.");
  return toBooking(row);
}

/** Cancelling by the user leaves the line on purpose, so the payment stays watching: false. */
export async function cancelBooking(id: string, userId: string): Promise<Booking> {
  assertBookingId(id);
  const [row] = await query<BookingRow>(
    `update bookings set status = 'released', reason = 'cancelled', updated_at = now()
      where id = $1::uuid and user_id = $2 and status in ('pending', 'booked') returning ${BOOKING_COLUMNS}`,
    [id, userId],
  );
  if (row) return toBooking(row);
  const [existing] = await query<BookingRow>(`select ${BOOKING_COLUMNS} from bookings where id = $1::uuid and user_id = $2`, [id, userId]);
  if (!existing) throw new ApiError(404, "booking_not_found", "No such booking.");
  return toBooking(existing);
}

/* ------------------------ booking requests ------------------------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Booking ids are UUIDs; anything else cannot exist, so it is a 404 without touching the database. */
export function assertBookingId(id: string): void {
  if (!UUID_RE.test(id)) throw new ApiError(404, "booking_not_found", "No such booking.");
}

/** The empty request shown for a service the customer has not saved yet. */
export function blankRequest(system: SystemId, email: string): RequestResponse {
  return toResponse(system, defaultRequest(embassyToday(), email), null);
}

function toResponse(system: SystemId, request: BookingRequest, updatedAt: string | null): RequestResponse {
  return { request, updatedAt, complete: isComplete(system, request) };
}

export async function getRequest(userId: string, system: SystemId, email: string): Promise<RequestResponse> {
  const [row] = await query<{ request: BookingRequest; updated_at: Date }>(
    "select request, updated_at from booking_requests where user_id = $1 and system = $2",
    [userId, system],
  );
  if (row) return toResponse(system, row.request, row.updated_at.toISOString());
  return blankRequest(system, email);
}

type Run = <T extends QueryResultRow>(text: string, params: unknown[]) => Promise<T[]>;

/** Queries on a transaction's own connection, shaped like `query`. */
const runOn = (client: PoolClient): Run => async <T extends QueryResultRow>(text: string, params: unknown[]) =>
  (await client.query<T>(text, params)).rows;

/** Saving a party, queueing it and recording its payment all take this, so none slips past another. */
export async function lockParty(client: PoolClient, userId: string, system: SystemId): Promise<void> {
  await client.query("select pg_advisory_xact_lock(hashtext($1))", [`party:${userId}:${system}`]);
}

/** Groups of five bought by the newest payment for a plan: 0 = none, 1 = up to five people, 2 = up to ten. */
async function boughtGroups(userId: string, system: SystemId, plan: PlanId, run: Run): Promise<0 | 1 | 2> {
  const [base] = await run<{ groups: string | null; extra: boolean }>(
    `select p.result->>'groups' as groups,
            exists (select 1 from payments x
                     where x.user_id = p.user_id and x.system = p.system and x.plan = p.plan || '_extra'
                       and x.session_id like $4 and x.created_at >= p.created_at) as extra
       from payments p
      where p.user_id = $1 and p.system = $2 and p.plan = $3 and p.session_id like $4
        -- Cancelled alerts cover nobody.
        and (p.plan <> 'notify' or exists (select 1 from alert_subscriptions a
                                            where a.user_id = p.user_id and a.system = p.system and a.active))
      order by p.created_at desc
      limit 1`,
    [userId, system, plan, paidSessionPattern()],
  );
  if (!base) return 0;
  return base.groups === "2" || base.extra ? 2 : 1;
}

/** Automatic booking still owes something: waiting, held, stuck, or an appointment that has not passed. */
async function bookingLive(userId: string, system: SystemId, run: Run): Promise<boolean> {
  const now = new Date();
  const [row] = await run<{ live: boolean }>(
    `select exists (select 1 from payments
                     where user_id = $1 and system = $2 and plan = 'autobook' and session_id like $3
                       and (result->>'watching' = 'true' or result->>'held' = 'true' or result->>'needs_attention' = 'true'))
         or exists (select 1 from bookings
                     where user_id = $1 and system = $2 and (status = 'pending' or (status = 'booked' and slot > $4))) as live`,
    [userId, system, paidSessionPattern(), `${embassyToday(now)}T${embassyClock(now)}`],
  );
  return row.live;
}

/** As `boughtGroups`, but a used or cancelled plan counts as none: it limits nobody and takes no top-up. */
export async function paidGroups(userId: string, system: SystemId, plan: PlanId, run: Run = query): Promise<0 | 1 | 2> {
  if (plan === "autobook" && !(await bookingLive(userId, system, run))) return 0;
  return boughtGroups(userId, system, plan, run);
}

/**
 * Automatic booking decides the limit while it is live, because it is what books the people; otherwise
 * the alerts plan does. Nobody without a live plan is limited: checkout charges them for their party.
 */
export async function partyStatus(userId: string, system: SystemId, run: Run = query): Promise<PartyStatus> {
  const auto = await paidGroups(userId, system, "autobook", run);
  const plan: PlanId = auto ? "autobook" : "notify";
  const groups = auto || (await paidGroups(userId, system, "notify", run));
  const [held] = await run<{ one: number }>(
    "select 1 as one from payments where user_id = $1 and system = $2 and plan = 'autobook' and session_id like $3 and result->>'held' = 'true' limit 1",
    [userId, system, paidSessionPattern()],
  );
  return { limit: groups === 1 ? plan : null, held: !!held };
}

const groupRequired = (plan: PlanId) =>
  new ApiError(402, `group_required_${plan}`, `You paid for up to ${GROUP_SIZE} people. Pay once more to add up to ${MAX_PERSONS}.`);

/** Start automatic booking that was held, once the party fits what was paid for. True if one started. */
export async function releaseHeld(client: PoolClient, userId: string, system: SystemId, people: number): Promise<boolean> {
  if (people > GROUP_SIZE && (await boughtGroups(userId, system, "autobook", runOn(client))) !== 2) return false;
  const { rowCount } = await client.query(
    `update payments set result = (result - 'held') || '{"watching": true}'::jsonb
      where user_id = $1 and system = $2 and plan = 'autobook' and result->>'held' = 'true'`,
    [userId, system],
  );
  if (rowCount) await client.query("select pg_notify('match_needed', $1)", [system]);
  return !!rowCount;
}

export async function saveRequest(userId: string, system: SystemId, request: BookingRequest): Promise<RequestResponse> {
  return transaction(async (client) => {
    await lockParty(client, userId, system);
    const run = runOn(client);
    if (request.persons.length > GROUP_SIZE) {
      const { limit } = await partyStatus(userId, system, run);
      if (limit) throw groupRequired(limit);
    }
    const [row] = await run<{ updated_at: Date }>(
      `insert into booking_requests (user_id, system, request) values ($1, $2, $3)
       on conflict (user_id, system) do update set request = excluded.request, updated_at = now()
       returning updated_at`,
      [userId, system, JSON.stringify(request)],
    );
    await releaseHeld(client, userId, system, request.persons.length);
    return { ...toResponse(system, request, row.updated_at.toISOString()), ...(await partyStatus(userId, system, run)) };
  });
}

/* --------------------------- paid plans ---------------------------- */

interface PaidInfo {
  sessionId: string;
  subscriptionId?: string | null;
  system: SystemId;
  plan: PlanId;
  groups?: Groups;
  extra?: boolean;
}

/** The bot link that connects an account to its alerts, when the bot username is configured. */
function botLink(code: string): string | null {
  const bot = process.env.TELEGRAM_BOT_USERNAME?.replace(/^@/, "");
  return bot ? `https://t.me/${bot}?start=${code}` : null;
}

/** The caller's switched-on alert subscriptions, newest first, one per service. */
export async function listAlerts(userId: string): Promise<AlertSubscription[]> {
  const rows = await query<{ system: SystemId; telegram_code: string; linked: boolean }>(
    `select distinct on (system) system, telegram_code, telegram_chat_id is not null as linked
       from alert_subscriptions
      where user_id = $1 and active
      order by system, created_at desc`,
    [userId],
  );
  return rows.map((r) => ({ id: r.telegram_code, system: r.system, telegramUrl: botLink(r.telegram_code), linked: r.linked }));
}

/**
 * Turn a verified payment into what was bought. Idempotent per checkout session, and safe when the
 * browser return and Stripe's webhook arrive at the same moment.
 *  - notify   : Telegram alerts for this service
 *  - autobook : a queued booking for the earliest slot that fits the window, else the bot keeps watching
 */
export function fulfilPayment(paid: PaidInfo, userId: string): Promise<ConfirmResponse> {
  // One transaction on one connection: the lock makes a second delivery wait its turn, and either
  // everything that was bought is saved or nothing is.
  return transaction(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [`payment:${paid.sessionId}`]);
    const { rows: [done] } = await client.query<{ result: ConfirmResponse }>("select result from payments where session_id = $1", [
      paid.sessionId,
    ]);
    if (done) return done.result;
    await lockParty(client, userId, paid.system);

    let result: ConfirmResponse & { groups?: Groups; subscriptionId?: string | null; attention?: "unneeded_topup" };
    if (paid.extra) {
      // Coverage was checked when checkout opened, not when the money arrived: it may be paid twice.
      const needed = (await paidGroups(userId, paid.system, paid.plan, runOn(client))) === 1;
      // Stored under its own plan name: the bot books once for every "autobook" row, and a second
      // alert subscription would send every message twice.
      result = { plan: paid.plan, system: paid.system, booking: null, alert: null, watching: false, extra: true, subscriptionId: paid.subscriptionId ?? null, attention: needed ? undefined : "unneeded_topup" };
    } else if (paid.plan === "notify") {
      const code = randomBytes(12).toString("hex");
      await client.query(
        // A user who already linked Telegram (by phone or an earlier code) gets alerts straight away.
        `insert into alert_subscriptions (user_id, system, telegram_code, stripe_subscription_id, telegram_chat_id)
         values ($1, $2, $3, $4, (select telegram_chat_id from users where id = $1))`,
        [userId, paid.system, code, paid.subscriptionId ?? null],
      );
      const alert: AlertSubscription = { id: code, system: paid.system, telegramUrl: botLink(code) };
      result = { plan: "notify", system: paid.system, booking: null, alert, watching: false, groups: paid.groups ?? 1 };
    } else {
      // People may have been added in another tab while this payment was open.
      const { rows: [saved] } = await client.query<{ people: number }>(
        "select jsonb_array_length(request->'persons') as people from booking_requests where user_id = $1 and system = $2",
        [userId, paid.system],
      );
      const held = (saved?.people ?? 1) > GROUP_SIZE * (paid.groups ?? 1);
      result = { plan: "autobook", system: paid.system, booking: null, alert: null, watching: !held, groups: paid.groups ?? 1, held };
    }
    await client.query("insert into payments (session_id, user_id, system, plan, result) values ($1, $2, $3, $4, $5)", [
      paid.sessionId,
      userId,
      paid.system,
      paid.extra ? `${paid.plan}_extra` : paid.plan,
      JSON.stringify(result),
    ]);
    if (paid.extra) {
      if (paid.plan === "autobook" && (await releaseHeld(client, userId, paid.system, MAX_PERSONS))) {
        result.watching = true;
        await client.query("update payments set result = $2 where session_id = $1", [paid.sessionId, JSON.stringify(result)]);
      }
      if (result.attention) {
        await tellAdmin(client, userId, `unneeded_topup:${paid.sessionId}`, `a ${paid.plan} top-up added nothing. Refund or cancel it in Stripe.`);
      }
    } else if (paid.plan === "autobook" && result.watching) {
      // Delivered when the transaction commits, so the bot never looks for a payment that is not there yet.
      await client.query("select pg_notify('match_needed', $1)", [paid.system]);
    }
    return result;
  });
}

/** A Telegram message to the administrator, if one is configured. Admin lists the payment either way. */
async function tellAdmin(client: PoolClient, userId: string, dedupeKey: string, what: string): Promise<void> {
  const chat = process.env.TELEGRAM_ADMIN_CHAT_ID ?? process.env.ADMIN_TELEGRAM_CHAT_ID;
  if (!chat) return;
  await client.query(
    `insert into notifications (user_id, kind, dedupe_key, channel, address, message)
     values (null, 'needs_attention', $1, 'telegram', $2, 'Payment to check for ' || (select email from users where id = $3) || ': ' || $4)
     on conflict (dedupe_key) do nothing`,
    [`${dedupeKey}:${chat}`, chat, userId, what],
  );
  await client.query("select pg_notify('notify_needed', '')");
}

/* ---------------------------- bot support --------------------------- */

/** The monthly alerts subscription ended in Stripe: the bot stops sending those alerts. */
export async function endSubscription(subscriptionId: string): Promise<void> {
  await transaction(async (client) => {
    const { rows: alerts } = await client.query<{ user_id: string; system: SystemId }>(
      "select user_id, system from alert_subscriptions where stripe_subscription_id = $1",
      [subscriptionId],
    );
    for (const a of alerts) await lockParty(client, a.user_id, a.system);
    await client.query("update alert_subscriptions set active = false where stripe_subscription_id = $1", [subscriptionId]);
    // A cancelled top-up stops covering the extra people.
    await client.query("update payments set plan = 'notify_extra_ended' where plan = 'notify_extra' and result->>'subscriptionId' = $1", [subscriptionId]);
    // The top-up is a subscription of its own and goes on billing after the alerts it extended have ended.
    for (const a of alerts) {
      const { rows: orphans } = await client.query<{ session_id: string }>(
        `update payments p set result = result || '{"attention": "orphan_topup"}'::jsonb
          where p.user_id = $1 and p.system = $2 and p.plan = 'notify_extra' and p.result->>'attention' is null
            and not exists (select 1 from alert_subscriptions s where s.user_id = p.user_id and s.system = p.system and s.active)
          returning session_id`,
        [a.user_id, a.system],
      );
      for (const o of orphans) {
        await tellAdmin(client, a.user_id, `orphan_topup:${o.session_id}`, "alerts were cancelled but the top-up still bills. Cancel it in Stripe.");
      }
    }
  });
}

/** A stable per-user code so autobook customers can optionally link Telegram later. */
export async function getOrCreateTelegramCode(userId: string): Promise<string> {
  const [existing] = await query<{ code: string | null }>("select telegram_code as code from users where id = $1", [userId]);
  if (!existing) throw new ApiError(404, "user_not_found", "No such user.");
  if (existing.code) return existing.code;

  const code = randomBytes(12).toString("hex");
  const [updated] = await query<{ code: string }>(
    "update users set telegram_code = $2 where id = $1 and telegram_code is null returning telegram_code as code",
    [userId, code],
  );
  if (updated) return updated.code;

  // Another request won the race; use the code it stored.
  const [again] = await query<{ code: string }>("select telegram_code as code from users where id = $1", [userId]);
  if (!again) throw new ApiError(404, "user_not_found", "No such user.");
  return again.code;
}

/** The optional "get updates on Telegram too" link for automatic-booking customers. */
export async function getTelegramLink(userId: string): Promise<string | null> {
  const code = await getOrCreateTelegramCode(userId);
  const bot = process.env.TELEGRAM_BOT_USERNAME?.replace(/^@/, "");
  return bot ? `https://t.me/${bot}?start=${code}` : null;
}

/**
 * Save or clear the optional E.164 phone used for Telegram linking. Numbers are not unique and never
 * rejected as taken, so the answer reveals nothing about other accounts and nobody can block a number.
 * The bot links by phone only when the Telegram contact is the sender's own and exactly one paying
 * account has that number; otherwise the customer uses the one-time /start link.
 */
export async function setUserPhone(userId: string, phone: string | null): Promise<string | null> {
  await query("update users set phone = $2 where id = $1", [userId, phone]);
  return phone;
}

/** Read the optional stored phone for prefill. */
export async function getUserPhone(userId: string): Promise<string | null> {
  const [row] = await query<{ phone: string | null }>("select phone from users where id = $1", [userId]);
  return row?.phone ?? null;
}
