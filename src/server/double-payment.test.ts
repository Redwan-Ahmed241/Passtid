import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import { booking, closeDb, customer, needsDb, payment, paymentRow } from "../../test/db.ts";
import { POST as checkout } from "@/app/api/v1/checkout/route";
import { sessionCookie } from "./session.ts";
import { fulfilPayment, partyStatus } from "./store.ts";

after(closeDb);

async function pay(user: { id: string; email: string }, body: object = {}) {
  const res = await checkout(
    new Request("http://localhost/api/v1/checkout", {
      method: "POST",
      headers: { cookie: sessionCookie(user).split(";")[0] },
      body: JSON.stringify({ system: "passport", plan: "autobook", ...body }),
    }),
  );
  return { status: res.status, body: (await res.json()) as { url?: string; error?: { code: string } } };
}

describe("a second full payment for automatic booking", needsDb, () => {
  test("a customer who has not paid can pay", async () => {
    assert.equal((await pay(await customer())).status, 201);
  });

  for (const [name, result, code] of [
    ["the bot is still looking", { watching: true }, "already_paid"],
    ["the bot stopped and needs help", { needs_attention: true }, "already_paid"],
    ["the booking is held for more people", { held: true }, "payment_held"],
  ] as const) {
    test(`is refused while ${name}`, async () => {
      const user = await customer();
      await payment(user.id, result);
      const res = await pay(user);
      assert.deepEqual([res.status, res.body.error?.code], [409, code]);
    });
  }

  // The bot books nobody who still has a booking row, even one whose date has passed.
  for (const [status, slot] of [["pending", "2099-01-05T09:30"], ["booked", "2099-01-05T09:30"], ["booked", "2020-01-05T09:30"]]) {
    test(`is refused while a booking is ${status} for ${slot}`, async () => {
      const user = await customer();
      await payment(user.id, {});
      await booking(user.id, status, slot);
      const res = await pay(user);
      assert.deepEqual([res.status, res.body.error?.code], [409, "active_booking_exists"]);
    });
  }

  test("is allowed again after the customer cancelled", async () => {
    const user = await customer();
    await payment(user.id, {});
    await booking(user.id, "released", "2099-01-05T09:30", "cancelled");
    assert.equal((await pay(user)).status, 201);
  });

  test("does not stop alerts, the other service or a top-up", async () => {
    const user = await customer();
    await payment(user.id, { watching: true });
    assert.equal((await pay(user, { plan: "notify" })).status, 201);
    assert.equal((await pay(user, { extra: true, people: 2 })).status, 201);
    assert.equal((await pay(user, { system: "coordination_number" })).body.error?.code, "incomplete_details");
  });
});

describe("two checkouts opened before either was paid", needsDb, () => {
  const paid = () => ({ sessionId: `cs_live_${randomUUID()}`, system: "passport", plan: "autobook", people: 1 }) as const;

  test("the second payment is set aside for a refund and never queued", async () => {
    const user = await customer();
    const [first, second] = [paid(), paid()];
    assert.equal((await fulfilPayment(first, user.id)).watching, true);
    const result = await fulfilPayment(second, user.id);
    assert.equal(result.watching, false);
    assert.equal(result.duplicate, true);
    const row = await paymentRow(second.sessionId);
    // The bot books once for every "autobook" row, so it must not be one.
    assert.equal(row.plan, "autobook_duplicate");
    assert.equal(row.result.attention, "duplicate");
    assert.equal((await paymentRow(first.sessionId)).result.watching, true);
  });

  test("arriving at the same moment, exactly one is queued", async () => {
    const user = await customer();
    const results = await Promise.all([fulfilPayment(paid(), user.id), fulfilPayment(paid(), user.id)]);
    assert.deepEqual(results.map((r) => r.watching).sort(), [false, true]);
  });

  test("the same payment delivered twice is not a duplicate", async () => {
    const user = await customer();
    const once = paid();
    await fulfilPayment(once, user.id);
    assert.equal((await fulfilPayment(once, user.id)).duplicate, undefined);
  });
});

describe("what a returning customer is shown", needsDb, () => {
  const state = async (id: string) => (await partyStatus(id, "passport")).autobook;

  test("nothing without a live payment", async () => {
    const user = await customer();
    assert.equal(await state(user.id), null);
    await payment(user.id, {});
    assert.equal(await state(user.id), null);
  });

  test("that the bot is watching, after a reload too", async () => {
    const user = await customer();
    await payment(user.id, { watching: true });
    assert.equal(await state(user.id), "watching");
  });

  test("that the booking needs attention", async () => {
    const user = await customer();
    await payment(user.id, { needs_attention: true });
    assert.equal(await state(user.id), "attention");
  });

  test("the booking itself once there is one", async () => {
    const user = await customer();
    await payment(user.id, { needs_attention: true });
    await booking(user.id, "booked");
    assert.equal(await state(user.id), "booked");
  });
});
