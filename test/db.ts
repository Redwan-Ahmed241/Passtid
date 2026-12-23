/**
 * Database for the tests that run real SQL. Only a database on this machine is accepted: local
 * development uses the live database, and a test must never be able to write to it.
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

const url = process.env.TEST_DATABASE_URL;
if (url && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)) {
  throw new Error("TEST_DATABASE_URL must be a throwaway database on this machine.");
}
// Never fall through to a DATABASE_URL that is already set: it may be the live one.
delete process.env.DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
// Tests must not reach Stripe or Telegram.
delete process.env.STRIPE_SECRET_KEY;
delete process.env.TELEGRAM_ADMIN_CHAT_ID;
delete process.env.ADMIN_TELEGRAM_CHAT_ID;
process.env.AUTH_SECRET = "test-secret";

/** Pass to `describe`: skips, with the reason, when there is no test database. */
export const needsDb = { skip: url ? false : "TEST_DATABASE_URL is not set" };

export const closeDb = () => (globalThis as unknown as { __pool?: Pool }).__pool?.end();

const { query } = await import("@/server/db");

const person = { firstName: "Anna", lastName: "Berg", personalNumber: "19900101-1234", phone: "+447700900123" };

/** A customer with a complete passport request for this many people. */
export async function customer(people = 1): Promise<{ id: string; email: string }> {
  const id = randomUUID();
  const email = `${id}@example.com`;
  await query("insert into users (id, email, password_hash) values ($1, $2, 'x')", [id, email]);
  const request = { persons: Array(people).fill(person), email, window: { ranges: [], emergency: true } };
  await query("insert into booking_requests (user_id, system, request) values ($1, 'passport', $2)", [id, JSON.stringify(request)]);
  return { id, email };
}

/** A stored automatic-booking payment, as the website or the bot left it. */
export async function payment(userId: string, result: object, sessionId = `cs_live_${randomUUID()}`): Promise<string> {
  await query("insert into payments (session_id, user_id, system, plan, result) values ($1, $2, 'passport', 'autobook', $3)", [
    sessionId,
    userId,
    JSON.stringify({ plan: "autobook", system: "passport", booking: null, watching: false, people: 1, ...result }),
  ]);
  return sessionId;
}

export async function booking(userId: string, status: string, slot = "2099-01-05T09:30", reason: string | null = null): Promise<string> {
  const [row] = await query<{ id: string }>(
    "insert into bookings (user_id, system, slot, status, reason) values ($1, 'passport', $2, $3, $4) returning id",
    [userId, slot, status, reason],
  );
  return row.id;
}

export async function paymentRow(sessionId: string): Promise<{ plan: string; result: Record<string, unknown> }> {
  const [row] = await query<{ plan: string; result: Record<string, unknown> }>("select plan, result from payments where session_id = $1", [sessionId]);
  return row;
}
