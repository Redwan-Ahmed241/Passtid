import { MAX_PERSONS, isPlanId, isSystemId, type CheckoutResponse } from "@/lib/types";
import { groupsFor } from "@/lib/plans";
import { autobookState, getRequest, listAlerts, paidPeople } from "@/server/store";
import { SLOT_RE, errorJson, handle, json, requireUser, readJson } from "@/server/http";
import { createCheckout } from "@/server/payments";

/** Start paying for a plan. Only a complete booking request can be paid for. */
export async function POST(request: Request) {
  return handle(async () => {
    const user = await requireUser(request);
    const body = (await readJson(request)) as { system?: unknown; plan?: unknown; slot?: unknown; extra?: unknown; people?: unknown };
    if (!isSystemId(body.system)) return errorJson(422, "invalid_system", "`system` must be passport or coordination_number.");
    if (!isPlanId(body.plan)) return errorJson(422, "invalid_plan", "`plan` must be notify or autobook.");
    const slot = typeof body.slot === "string" && SLOT_RE.test(body.slot) ? body.slot : null;

    // A top-up raises a bought plan to more people: alerts to ten, automatic booking by the people asked for.
    const extra = body.extra === true;
    const saved = await getRequest(user.id, body.system, user.email);
    let people: number | undefined;
    if (extra) {
      const covered = await paidPeople(user.id, body.system, body.plan);
      if (covered === 0 || covered >= MAX_PERSONS) {
        return errorJson(409, "nothing_to_add", "There is no plan here that needs more people.");
      }
      if (body.plan === "autobook") {
        // The people paid for are the people added, so the browser can say how many without being able to underpay.
        people = Number(body.people);
        if (!Number.isInteger(people) || people < 1 || covered + people > MAX_PERSONS) {
          return errorJson(422, "invalid_people", `Choose between 1 and ${MAX_PERSONS - covered} more people.`);
        }
      }
    } else {
      // One automatic booking at a time: a second full payment would buy nothing.
      const state = body.plan === "autobook" ? await autobookState(user.id, body.system) : null;
      if (state === "held") {
        return errorJson(409, "payment_held", "You have already paid for this booking. Pay once more for the extra people, or remove them.");
      }
      if (state === "pending" || state === "booked") {
        return errorJson(409, "active_booking_exists", "You already have a booking for this service. Cancel it before paying for another.");
      }
      if (state) {
        return errorJson(409, "already_paid", "You have already paid for automatic booking for this service. There is nothing more to pay.");
      }
      if (!saved.complete) {
        return errorJson(422, "incomplete_details", "Complete the people and email details for this service before paying.");
      }
      // A second alerts subscription for the same service would bill twice for the same messages.
      if (body.plan === "notify" && (await listAlerts(user.id)).some((a) => a.system === body.system)) {
        return errorJson(409, "already_subscribed", "Telegram alerts are already on for this service.");
      }
    }
    // The price comes from the people the server has saved, never from the browser.
    const groups = groupsFor(saved.request.persons.length);
    if (body.plan === "autobook" && !extra) people = saved.request.persons.length;
    const origin = new URL(request.url).origin;
    const checkout = await createCheckout(
      { userId: user.id, email: user.email, system: body.system, plan: body.plan, slot, groups, extra, people },
      origin,
    );
    return json<CheckoutResponse>(checkout, 201);
  });
}
