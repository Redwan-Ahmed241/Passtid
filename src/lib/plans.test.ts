// Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, chargeCents, expectedCents, formatPrice, groupsFor, perPersonCents, planFor, quotedCents } from "./plans.ts";

test("automatic booking costs £12.87 for every person, up to ten", () => {
  const plan = planFor("autobook");
  assert.equal(plan.amountCents, 1287);
  for (const [people, pence] of [[1, 1287], [2, 2574], [5, 6435], [6, 7722], [10, 12870]]) {
    assert.equal(perPersonCents(plan, people), pence);
  }
});

test("a top-up for automatic booking is paid per person added", () => {
  assert.equal(perPersonCents(planFor("autobook"), 3), 3861);
});

test("alerts stay £4 for up to five people and double for six to ten, a top-up once", () => {
  const plan = planFor("notify");
  assert.equal(plan.amountCents, 400);
  for (const people of [1, 5]) assert.equal(chargeCents(plan, groupsFor(people), false), 400);
  for (const people of [6, 10]) assert.equal(chargeCents(plan, groupsFor(people), false), 800);
  assert.equal(chargeCents(plan, 2, true), 400);
});

test("the price shows as pounds", () => {
  assert.equal(formatPrice({ amountCents: DEFAULTS.autobook }), "£12.87");
});

test("a session keeps the price it was opened at; a missing or odd quote is ignored", () => {
  assert.equal(quotedCents("3000"), 3000);
  for (const bad of [undefined, null, "", "abc", "12.5", "-5", "10", "9999999", 3000]) assert.equal(quotedCents(bad), null);
});

test("the amount Stripe must have taken: the quote, else the price of what was bought", () => {
  const auto = planFor("autobook");
  const notify = planFor("notify");
  assert.equal(expectedCents(auto, { quoted: 3861, people: 3, groups: 1, extra: false }), 3861);
  assert.equal(expectedCents(auto, { quoted: null, people: 3, groups: 1, extra: false }), 3861);
  // A session opened before per-person pricing: one price per group of five.
  assert.equal(expectedCents(auto, { quoted: null, groups: 2, extra: false }), 2574);
  assert.equal(expectedCents(notify, { quoted: null, groups: 2, extra: false }), 800);
});
