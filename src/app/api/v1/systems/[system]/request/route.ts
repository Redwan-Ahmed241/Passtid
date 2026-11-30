import { isSystemId } from "@/lib/types";
import { getRequest, partyStatus, saveRequest } from "@/server/store";
import { errorJson, handle, json, parseBookingRequest, requireUser, readJson } from "@/server/http";

type Ctx = { params: Promise<{ system: string }> };

/** The caller's saved people, email and booking window for one service. */
export async function GET(request: Request, { params }: Ctx) {
  const { system } = await params;
  return handle(async () => {
    const user = await requireUser(request);
    if (!isSystemId(system)) return errorJson(404, "unknown_system", `Unknown system “${system}”.`);
    return json({ ...(await getRequest(user.id, system, user.email)), ...(await partyStatus(user.id, system)) });
  });
}

export async function PUT(request: Request, { params }: Ctx) {
  const { system } = await params;
  return handle(async () => {
    const user = await requireUser(request);
    if (!isSystemId(system)) return errorJson(404, "unknown_system", `Unknown system “${system}”.`);
    return json(await saveRequest(user.id, system, parseBookingRequest(await readJson(request))));
  });
}
