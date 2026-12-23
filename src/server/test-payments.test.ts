import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { booking, closeDb, customer, needsDb, payment, paymentRow } from "../../test/db.ts";
import { query, transaction } from "./db.ts";
import { listSlots, releaseHeld } from "./store.ts";

after(closeDb);

describe("on the live site, a Stripe test payment is never queued", needsDb, () => {
  const mode = process.env.NODE_ENV;
  before(() => void Object.assign(process.env, { NODE_ENV: "production" }));
  after(() => void Object.assign(process.env, { NODE_ENV: mode ?? "test" }));

  /** A booking that made no progress for 20 minutes, linked to its payment as the bot leaves it. */
  async function stale(sessionId: string) {
    const user = await customer();
    const id = await booking(user.id, "pending");
    await query("update bookings set heartbeat = now() - interval '20 minutes' where id = $1::uuid", [id]);
    await payment(user.id, { booking: { id } }, sessionId);
    await listSlots("passport", user.id);
    return (await paymentRow(sessionId)).result.watching;
  }

  test("a stalled booking puts a live payment back in line", async () => {
    assert.equal(await stale(`cs_live_${randomUUID()}`), true);
  });

  test("a stalled booking leaves a test payment out", async () => {
    assert.equal(await stale(`cs_test_${randomUUID()}`), false);
  });

  test("a stalled booking that was put back by hand keeps the customer's place", async () => {
    const user = await customer();
    const id = await booking(user.id, "pending");
    await query("update bookings set heartbeat = now() - interval '20 minutes' where id = $1::uuid", [id]);
    // Re-queued from admin: the payment has no link to the booking.
    const used = await payment(user.id, {});
    const fake = await payment(user.id, {}, `cs_test_${randomUUID()}`);
    await listSlots("passport", user.id);
    assert.equal((await paymentRow(used)).result.watching, true);
    assert.equal((await paymentRow(fake)).result.watching, false);
  });

  test("releasing a held booking leaves a held test payment out", async () => {
    const user = await customer();
    const live = await payment(user.id, { held: true });
    const fake = await payment(user.id, { held: true }, `cs_test_${randomUUID()}`);
    await transaction((client) => releaseHeld(client, user.id, "passport", 1));
    assert.equal((await paymentRow(live)).result.watching, true);
    assert.equal((await paymentRow(fake)).result.watching, false);
  });
});
