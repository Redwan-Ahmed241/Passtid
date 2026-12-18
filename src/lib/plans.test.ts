// Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, chargeCents, formatPrice, groupsFor, planFor, quotedCents } from "./plans.ts";

test("automatic booking costs £12.87 for up to five people and twice that for six to ten", () => {
  const plan = planFor("autobook");
  assert.equal(plan.amountCents, 1287);
  for (const people of [1, 5]) assert.equal(chargeCents(plan, groupsFor(people), false), 1287);
  for (const people of [6, 10]) assert.equal(chargeCents(plan, groupsFor(people), false), 2574);
});

test("a top-up costs one more price, whatever the party", () => {
  assert.equal(chargeCents(planFor("autobook"), 2, true), 1287);
});

test("alerts stay £4 and the price shows as pounds", () => {
  assert.equal(DEFAULTS.notify, 400);
  assert.equal(formatPrice({ amountCents: DEFAULTS.autobook }), "£12.87");
});

test("a session keeps the price it was opened at; a missing or odd quote is ignored", () => {
  assert.equal(quotedCents("3000"), 3000);
  for (const bad of [undefined, null, "", "abc", "12.5", "-5", "10", "9999999", 3000]) assert.equal(quotedCents(bad), null);
});
