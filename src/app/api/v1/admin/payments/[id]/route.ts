import { adminResolvePayment } from "@/server/admin";
import { errorJson, handle, json, readJson, requireAdmin } from "@/server/http";

type Ctx = { params: Promise<{ id: string }> };

/** Settle a payment that needs attention: put it back in the bot's line, or record that it was refunded. */
export async function PATCH(request: Request, { params }: Ctx) {
  const { id } = await params;
  return handle(async () => {
    requireAdmin(request);
    const body = (await readJson(request)) as { action?: unknown };
    if (body.action !== "requeue" && body.action !== "refunded") {
      return errorJson(422, "invalid_action", "`action` must be requeue or refunded.");
    }
    await adminResolvePayment(id, body.action);
    return json({ ok: true });
  });
}
