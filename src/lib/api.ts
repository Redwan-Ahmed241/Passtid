import type {
  ApiErrorBody,
  Booking,
  CheckoutResponse,
  ConfirmResponse,
  PlanId,
  PlansResponse,
  BookingRequest,
  PhoneResponse,
  RequestResponse,
  SlotsResponse,
  SystemId,
  User,
  AdminBookingPatch,
  AdminOverview,
  TextOverrides,
  Ticket,
  TicketCategory,
  TicketStatus,
  AlertsResponse,
  Feedback,
  FeedbackInput,
  FeedbackStatus,
  MyFeedbackResponse,
  PublicFeedback,
} from "./types";

/** Browser client for this app's own route handlers (src/app/api/v1). Requests carry the session cookie. */
const BASE = "/api/v1";

export function makeId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export class ApiRequestError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      credentials: "include",
      headers: { "Content-Type": "application/json", ...init.headers },
      cache: "no-store",
    });
  } catch {
    throw new ApiRequestError(0, "network", "Can't reach the booking service. Check your connection and try again.");
  }
  if (!res.ok) {
    let code = "http_error";
    let message = `The booking service answered ${res.status}.`;
    try {
      const body = (await res.json()) as ApiErrorBody;
      code = body.error.code;
      message = body.error.message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiRequestError(res.status, code, message);
  }
  return (await res.json()) as T;
}

export const api = {
  me: () => request<User>(`/auth/me`),
  login: (email: string, password: string) =>
    request<User>(`/auth/login`, { method: "POST", body: JSON.stringify({ email, password }) }),
  register: (email: string, password: string) =>
    request<User>(`/auth/register`, { method: "POST", body: JSON.stringify({ email, password }) }),
  forgotPassword: (email: string) =>
    request<{ ok: true }>(`/auth/forgot`, { method: "POST", body: JSON.stringify({ email }) }),
  resetPassword: (token: string, password: string) =>
    request<{ ok: true }>(`/auth/reset`, { method: "POST", body: JSON.stringify({ token, password }) }),
  logout: () => request<{ ok: true }>(`/auth/logout`, { method: "POST" }),

  slots: (system: SystemId, signal?: AbortSignal) =>
    request<SlotsResponse>(`/systems/${system}/slots`, { signal }),
  getRequest: (system: SystemId) => request<RequestResponse>(`/systems/${system}/request`),
  saveRequest: (system: SystemId, body: BookingRequest) =>
    request<RequestResponse>(`/systems/${system}/request`, { method: "PUT", body: JSON.stringify(body) }),

  book: (system: SystemId, slot: string) =>
    request<Booking>(`/bookings`, { method: "POST", body: JSON.stringify({ system, slot }) }),
  plans: () => request<PlansResponse>(`/plans`),
  checkout: (system: SystemId, plan: PlanId, slot: string | null, extra = false, people?: number) =>
    request<CheckoutResponse>(`/checkout`, { method: "POST", body: JSON.stringify({ system, plan, slot, extra, people }) }),
  alerts: () => request<AlertsResponse>(`/alerts`),
  confirmCheckout: (sessionId: string) =>
    request<ConfirmResponse>(`/checkout/confirm`, { method: "POST", body: JSON.stringify({ sessionId }) }),
  booking: (id: string) => request<Booking>(`/bookings/${encodeURIComponent(id)}`),
  cancel: (id: string) => request<Booking>(`/bookings/${encodeURIComponent(id)}`, { method: "DELETE" }),
  telegramLink: () => request<{ url: string | null }>(`/telegram/link`),
  loadPhone: () => request<PhoneResponse>(`/account/phone`),
  savePhone: (phone: string | null) =>
    request<PhoneResponse>(`/account/phone`, { method: "PUT", body: JSON.stringify({ phone }) }),

  texts: () => request<TextOverrides>(`/texts`),
  myTickets: () => request<{ tickets: Ticket[] }>(`/tickets`),
  createTicket: (input: { category: TicketCategory; system: SystemId | null; message: string }) =>
    request<Ticket>(`/tickets`, { method: "POST", body: JSON.stringify(input) }),

  adminOverview: () => request<AdminOverview>(`/admin/overview`),
  adminUpdateTicket: (token: string, patch: { status: TicketStatus; reply: string | null }) =>
    request<Ticket>(`/admin/tickets/${encodeURIComponent(token)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  adminSaveRequest: (clientId: string, system: SystemId, body: BookingRequest, seenAt: string | null) =>
    request<RequestResponse>(`/admin/requests/${encodeURIComponent(clientId)}/${system}`, { method: "PUT", body: JSON.stringify({ ...body, seenAt }) }),
  adminUpdateBooking: (id: string, patch: AdminBookingPatch) =>
    request<Booking>(`/admin/bookings/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  adminResolvePayment: (sessionId: string, action: "requeue" | "refunded") =>
    request<{ ok: true }>(`/admin/payments/${encodeURIComponent(sessionId)}`, { method: "PATCH", body: JSON.stringify({ action }) }),
  publishedFeedback: () => request<{ feedback: PublicFeedback[] }>(`/feedback`),
  myFeedback: () => request<MyFeedbackResponse>(`/feedback/mine`),
  saveFeedback: (body: FeedbackInput) => request<Feedback>(`/feedback/mine`, { method: "PUT", body: JSON.stringify(body) }),
  adminDeleteFeedback: (clientId: string) => request<{ ok: true }>(`/admin/feedback/${encodeURIComponent(clientId)}`, { method: "DELETE" }),
  adminSetFeedbackStatus: (clientId: string, status: FeedbackStatus, seenAt: string) =>
    request<Feedback>(`/admin/feedback/${encodeURIComponent(clientId)}`, { method: "PATCH", body: JSON.stringify({ status, seenAt }) }),
  adminSetTexts: (patch: Record<"en" | "sv", Record<string, string | null>>) =>
    request<TextOverrides>(`/admin/texts`, { method: "PUT", body: JSON.stringify(patch) }),
};
