import assert from "node:assert/strict";
import { test } from "node:test";
import { goToStep, showStep } from "./steps.ts";

/** The address bar and history as Next.js patches them: a state carrying its own `__NA` mark is not shown on screen. */
function browser(state: Record<string, unknown> | null) {
  const win = { location: { search: "", pathname: "/booking" }, shown: "", history: { state } as Record<string, unknown> };
  const write = (data: Record<string, unknown> | null, _: string, url: string) => {
    if (!data?.__NA) win.shown = url;
    win.history.state = { ...data, __NA: true };
  };
  Object.assign(win.history, { pushState: write, replaceState: write });
  Object.assign(globalThis, { window: win });
  return win;
}

test("changing the step on a freshly loaded page changes the screen, not only the address", () => {
  const win = browser({ __NA: true });
  showStep(2);
  assert.equal(win.shown, "/booking?step=2");
});

test("a corrected step still knows there is one behind it", () => {
  const win = browser({ __NA: true });
  goToStep(3);
  showStep(2);
  assert.equal(win.shown, "/booking?step=2");
  assert.equal((win.history.state as Record<string, unknown>).bookingStep, true);
});
