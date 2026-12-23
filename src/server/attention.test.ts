import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import { booking, closeDb, customer, needsDb, payment, paymentRow } from "../../test/db.ts";
import { PATCH } from "@/app/api/v1/admin/payments/[id]/route";
import type { BookingRequest } from "@/lib/types";
import { adminOverview, adminResolvePayment, adminSaveRequest, adminUpdateBooking } from "./admin.ts";
import { query } from "./db.ts";
import { sessionCookie } from "./session.ts";
import { autobookState, fulfilPayment } from "./store.ts";

after(closeDb);

const stuck = { needs_attention: true, failures: 3, failed_slots: { "2099-01-05T09:30": 2 }, last_error: "crash: timeout" };
const issuesOf = async (email: string) => (await adminOverview()).paymentIssues.filter((i) => i.email === email);

describe("payments the bot gave up on", needsDb, () => {
  test("are listed for the administrator with what went wrong", async () => {
    const user = await customer();
    const id = await payment(user.id, stuck);
    const [issue, ...more] = await issuesOf(user.email);
    assert.equal(more.length, 0);
    assert.deepEqual([issue.kind, issue.sessionId, issue.detail], ["needs_attention", id, "crash: timeout"]);
  });

  test("show the reason the embassy site gave for refusing the details", async () => {
    const user = await customer();
    await payment(user.id, { needs_attention: true, error: "Invalid personal number" });
    assert.equal((await issuesOf(user.email))[0].detail, "Invalid personal number");
  });

  test("a payment made twice is listed as well", async () => {
    const user = await customer();
    await payment(user.id, { watching: true });
    await fulfilPayment({ sessionId: `cs_live_${randomUUID()}`, system: "passport", plan: "autobook", people: 1 }, user.id);
    assert.deepEqual((await issuesOf(user.email)).map((i) => i.kind), ["duplicate"]);
  });

  test("leave the list once an administrator books by hand, and do not come back if that is cancelled", async () => {
    const user = await customer();
    await payment(user.id, stuck);
    const id = await booking(user.id, "released", "2099-01-05T09:30", "failed");
    await adminUpdateBooking(id, { status: "booked", reference: "ABC123" });
    assert.equal((await issuesOf(user.email)).length, 0);
    await adminUpdateBooking(id, { status: "released" });
    assert.equal(await autobookState(user.id, "passport"), null);
  });
});

describe("resolving a payment", needsDb, () => {
  test("putting the booking back by hand clears the failure counters too", async () => {
    const user = await customer();
    const sessionId = await payment(user.id, stuck);
    const id = await booking(user.id, "released", "2099-01-05T09:30", "failed");
    await adminUpdateBooking(id, { status: "pending" });
    const { result } = await paymentRow(sessionId);
    for (const key of ["needs_attention", "failures", "failed_slots", "last_error", "error"]) assert.equal(key in result, false, key);
  });

  test("requeue puts it back in line with a clean slate", async () => {
    const user = await customer();
    const id = await payment(user.id, stuck);
    await adminResolvePayment(id, "requeue");
    const { result } = await paymentRow(id);
    assert.equal(result.watching, true);
    // Leftover counters would make the bot stop again at once, or skip the slot.
    for (const key of ["needs_attention", "failures", "failed_slots", "last_error", "error"]) assert.equal(key in result, false, key);
    assert.equal((await issuesOf(user.email)).length, 0);
  });

  test("requeue is refused when more people are saved than were paid for", async () => {
    const user = await customer(1);
    const id = await payment(user.id, stuck);
    const [saved] = await query<{ request: BookingRequest; updated_at: Date }>("select request, updated_at from booking_requests where user_id = $1", [user.id]);
    const [person] = saved.request.persons;
    await adminSaveRequest(user.id, "passport", { ...saved.request, persons: [person, person] }, saved.updated_at.toISOString());
    await assert.rejects(adminResolvePayment(id, "requeue"), { status: 409, code: "group_required" });
    assert.equal((await paymentRow(id)).result.watching, false);
  });

  test("a payment that is not waiting for anyone cannot be requeued: it was used or cancelled", async () => {
    const user = await customer();
    const id = await payment(user.id, {});
    await assert.rejects(adminResolvePayment(id, "requeue"), { status: 409 });
    assert.equal((await paymentRow(id)).result.watching, false);
  });

  test("a payment made twice cannot be requeued", async () => {
    const user = await customer();
    await payment(user.id, { watching: true });
    const sessionId = `cs_live_${randomUUID()}`;
    await fulfilPayment({ sessionId, system: "passport", plan: "autobook", people: 1 }, user.id);
    await assert.rejects(adminResolvePayment(sessionId, "requeue"), { status: 409 });
  });

  test("a refunded payment no longer counts, so the customer can buy again", async () => {
    const user = await customer();
    const id = await payment(user.id, stuck);
    await adminResolvePayment(id, "refunded");
    assert.equal((await paymentRow(id)).plan, "autobook_refunded");
    assert.equal(await autobookState(user.id, "passport"), null);
    assert.equal((await issuesOf(user.email)).length, 0);
  });

  test("a held booking can be refunded too", async () => {
    const user = await customer(2);
    const id = await payment(user.id, { held: true });
    await adminResolvePayment(id, "refunded");
    assert.equal(await autobookState(user.id, "passport"), null);
  });

  test("a payment cannot be marked refunded while the bot is booking with it", async () => {
    const user = await customer();
    const id = await payment(user.id, stuck);
    await booking(user.id, "pending");
    await assert.rejects(adminResolvePayment(id, "refunded"), { status: 409 });
    assert.equal((await paymentRow(id)).plan, "autobook");
  });

  test("only an administrator can do it", async () => {
    const user = await customer();
    const id = await payment(user.id, stuck);
    const call = (cookie: string, action = "refunded") =>
      PATCH(new Request("http://localhost/x", { method: "PATCH", headers: { cookie }, body: JSON.stringify({ action }) }), { params: Promise.resolve({ id }) });
    assert.equal((await call("")).status, 404);
    assert.equal((await call(sessionCookie(user).split(";")[0])).status, 404);
    assert.equal((await paymentRow(id)).plan, "autobook");

    Object.assign(process.env, { ADMIN_EMAILS: "boss@example.com", ADMIN_PASSWORD: "a-long-test-password" });
    const admin = sessionCookie({ id: "boss", email: "boss@example.com" }).split(";")[0];
    assert.equal((await call(admin, "delete")).status, 422);
    assert.equal((await call(admin)).status, 200);
    assert.equal((await paymentRow(id)).plan, "autobook_refunded");
  });
});
