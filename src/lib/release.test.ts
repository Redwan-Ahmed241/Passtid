import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseLabel, releaseMessage } from "./release.ts";

test("the customer is told why a booking failed, and a crash is not called a taken slot", () => {
  assert.equal(releaseMessage("slot_gone"), "whyGone");
  assert.equal(releaseMessage("timed_out"), "whyTimeout");
  assert.equal(releaseMessage("details_rejected"), "whyDetails");
  assert.equal(releaseMessage("failed"), "whyFailed");
});

test("a reason this site does not know yet counts as a failure on our side", () => {
  assert.equal(releaseMessage("something_new"), "whyFailed");
  assert.equal(releaseMessage(null), "whyFailed");
});

test("nothing failed when the customer cancelled, another booking won or the bot only practised", () => {
  for (const reason of ["cancelled", "superseded", "rehearsal"]) assert.equal(releaseMessage(reason), null);
});

test("an administrator never sees a bot failure as cancelled", () => {
  assert.deepEqual(releaseLabel("failed"), { label: "Could not be booked", failed: true });
  assert.deepEqual(releaseLabel("details_rejected"), { label: "Details refused", failed: true });
  assert.deepEqual(releaseLabel("something_new"), { label: "Could not be booked", failed: true });
  assert.deepEqual(releaseLabel("cancelled"), { label: "Cancelled", failed: false });
  assert.deepEqual(releaseLabel("slot_gone"), { label: "Time was taken", failed: false });
});
