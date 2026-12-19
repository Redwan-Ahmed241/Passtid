import { MAX_PERSONS, isPlanId, isSystemId, type CheckoutResponse } from "@/lib/types";
import { groupsFor } from "@/lib/plans";
import { getRequest, listAlerts, paidPeople, partyStatus } from "@/server/store";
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
      // The booking already paid for is waiting for its top-up: a second full payment would not help.
      if (body.plan === "autobook" && (await partyStatus(user.id, body.system)).held) {
        return errorJson(409, "payment_held", "You have already paid for this booking. Pay once more for the extra people, or remove them.");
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
