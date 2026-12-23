import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { booking, closeDb, customer, needsDb, payment, paymentRow } from "../../test/db.ts";
import { adminOverview, adminResolvePayment, adminUpdateBooking } from "./admin.ts";
import { query } from "./db.ts";
import { listAlerts, listSlots } from "./store.ts";

after(closeDb);

/** A top-up of one more person, bought after the payment it extends. */
async function topUp(userId: string) {
  const id = `cs_live_${randomUUID()}`;
  await query("insert into payments (session_id, user_id, system, plan, result) values ($1, $2, 'passport', 'autobook_extra', $3)", [
    id,
    userId,
    JSON.stringify({ plan: "autobook", system: "passport", people: 1, extra: true }),
  ]);
  return id;
}

describe("refunding a booking with a top-up", needsDb, () => {
  test("lists the top-up for refund too, and it can be marked", async () => {
    const user = await customer();
    const base = await payment(user.id, { needs_attention: true });
    const extra = await topUp(user.id);
    await adminResolvePayment(base, "refunded");
    const issues = async () => (await adminOverview()).paymentIssues.filter((i) => i.email === user.email);
    assert.deepEqual((await issues()).map((i) => [i.sessionId, i.kind]), [[extra, "refunded_topup"]]);
    await adminResolvePayment(extra, "refunded");
    assert.equal((await issues()).length, 0);
  });
});

describe("a payment already used for a booking", needsDb, () => {
  test("is not put back in line when another booking stalls", async () => {
    const user = await customer();
    const spent = await payment(user.id, { booking: { id: randomUUID() } });
    const id = await booking(user.id, "pending");
    await query("update bookings set heartbeat = now() - interval '20 minutes' where id = $1::uuid", [id]);
    await listSlots("passport", user.id);
    assert.equal((await paymentRow(spent)).result.watching, false);
  });
});

describe("putting a booking back to pending", needsDb, () => {
  test("ties it to the payment so the bot picks it up", async () => {
    const user = await customer();
    const sessionId = await payment(user.id, { watching: true });
    const id = await booking(user.id, "released", "2099-01-05T09:30", "timed_out");
    await adminUpdateBooking(id, { status: "pending" });
    const { result } = await paymentRow(sessionId);
    assert.equal(result.watching, false);
    assert.equal((result.booking as { id: string }).id, id);
  });

  test("is refused when only a used payment is left", async () => {
    const user = await customer();
    await payment(user.id, { booking: { id: randomUUID() } });
    const id = await booking(user.id, "released", "2099-01-05T09:30", "timed_out");
    await assert.rejects(adminUpdateBooking(id, { status: "pending" }), { code: "payment_required" });
  });

  test("is refused when more people are saved than were paid for", async () => {
    const user = await customer(3);
    await payment(user.id, {});
    const id = await booking(user.id, "released", "2099-01-05T09:30", "timed_out");
    await assert.rejects(adminUpdateBooking(id, { status: "pending" }), { code: "group_required" });
  });
});

describe("alerts bought with a test card on the live site", needsDb, () => {
  const mode = process.env.NODE_ENV;
  before(() => void Object.assign(process.env, { NODE_ENV: "production" }));
  after(() => void Object.assign(process.env, { NODE_ENV: mode ?? "test" }));

  test("are not shown as on", async () => {
    const user = await customer();
    for (const [system, mode_] of [["passport", "test"], ["coordination_number", "live"]]) {
      const code = randomUUID();
      await query("insert into alert_subscriptions (user_id, system, telegram_code) values ($1, $2, $3)", [user.id, system, code]);
      await query("insert into payments (session_id, user_id, system, plan, result) values ($1, $2, $3, 'notify', $4)", [
        `cs_${mode_}_${randomUUID()}`,
        user.id,
        system,
        JSON.stringify({ alert: { id: code } }),
      ]);
    }
    assert.deepEqual((await listAlerts(user.id)).map((a) => a.system), ["coordination_number"]);
  });
});
