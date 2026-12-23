"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { choosePlan, usePlanChoice } from "./plan-choice";
import { goBackToStep, goToStep, showStep, stepFromUrl, type Step } from "./steps";
import { AlertTriangle, ArrowRight, BellRing, Bot, Check, CreditCard, Eye, EyeOff, Info, Loader2 } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { api, ApiRequestError } from "@/lib/api";
import { GROUP_SIZE, formatPrice, groupsFor } from "@/lib/plans";
import { LOCALES, useI18n } from "@/lib/i18n";
import { releaseMessage } from "@/lib/release";
import { site } from "@/lib/site";
import type { TranslationKey } from "@/lib/i18n/translations";
import { EMAIL_RE, canSaveDraft, isComplete } from "@/lib/applicants";
import { defaultRequest } from "@/lib/defaults";
import {
  SYSTEMS,
  SYSTEM_INFO,
  isSystemId,
  type BookingRequest,
  type AlertSubscription,
  type BookingWindow,
  type PartyStatus,
  type PlanId,
  type PlansResponse,
  type SlotsResponse,
  type SystemId,
} from "@/lib/types";
import { EMBASSY_TZ, addDays, clockOf, dayOf, embassyToday, formatDayLong, formatDayShort } from "@/lib/time";
import { describeWindow, matchesWindow, validateWindow } from "@/lib/window";
import { announceAuthChange, useMe } from "../auth/use-me";
import { ApplicantsEditor } from "./applicants-editor";
import { SlotListSkeleton, type ViewSlot } from "./slot-list";
import { FeedbackBox } from "./feedback-box";
import { SupportBox, SupportSignIn } from "./support-box";
import { WindowEditor } from "./window-editor";

const POLL_SLOTS_MS = 15_000;
const POLL_BOOKING_MS = 1_500;
const POLL_PARTY_MS = 30_000;

const STEP_KEYS: Record<Step, TranslationKey> = { 1: "stepService", 2: "stepDateTime", 3: "stepDetails", 4: "stepConfirm" };

const sameRequest = (a: BookingRequest, b: BookingRequest) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Everything typed or loaded belongs to one person. When that person signs out or the session ends,
 * start again from nothing. Signing in from a guest booking keeps what was typed.
 */
export function Booking() {
  const { loading, user } = useMe();
  const id = user?.id ?? null;
  const [owner, setOwner] = useState<{ id: string | null; generation: number }>({ id: null, generation: 0 });
  if (!loading && id !== owner.id) setOwner({ id, generation: owner.id ? owner.generation + 1 : owner.generation });
  return <BookingFlow key={owner.generation} />;
}

function BookingFlow() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const requested = params.get("system");
  const system: SystemId = requested === "coordination" ? "coordination_number" : isSystemId(requested) ? requested : "passport";
  const { loading: authLoading, user } = useMe();
  const { t, lang } = useI18n();
  const locale = LOCALES[lang];
  const slotLabel = useCallback((iso: string) => `${formatDayShort(iso, locale)} ${clockOf(iso)}`, [locale]);

  /** The person asked to book another service even though this one already has a booking. */
  const [startNew, setStartNew] = useState(false);
  // Anyone returning from the payment page had already agreed before paying.
  const [consent, setConsent] = useState(() => params.has("checkout"));
  const [drafts, setDrafts] = useState<Partial<Record<SystemId, BookingRequest>>>({});
  const [saved, setSaved] = useState<Partial<Record<SystemId, BookingRequest>>>({});
  const [slotsBy, setSlotsBy] = useState<Partial<Record<SystemId, SlotsResponse>>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Kept apart from loadError, which every successful slot refresh clears. */
  const [requestError, setRequestError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [plans, setPlans] = useState<PlansResponse | null>(null);
  const picked = usePlanChoice(params.get("plan"));
  const plan: PlanId = picked ?? "autobook";
  /** Alerts this customer already has, loaded with the page and added to after paying. */
  const [alerts, setAlerts] = useState<AlertSubscription[]>([]);
  /** Payments confirmed on this visit; the feedback form re-checks who may use it after each. */
  const [purchases, setPurchases] = useState(0);
  const [telegramUrl, setTelegramUrl] = useState<string | null>(null);
  // null = follow the contact email from the details step; a string = the customer chose another one.
  const [accountEmailInput, setAccountEmailInput] = useState<string | null>(null);
  const [accountPhone, setAccountPhone] = useState("");
  const [accountPassword, setAccountPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showAccountErrors, setShowAccountErrors] = useState(false);
  const [showDetailErrors, setShowDetailErrors] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [toast, setToast] = useState<{ id: number; text: string; tone: "ok" | "warn" } | null>(null);

  const announced = useRef(new Set<string>());
  const requestedFor = useRef(new Set<SystemId>());
  /** What the server says has been paid for, per service, compared with the saved party. */
  const [party, setParty] = useState<Partial<Record<SystemId, PartyStatus>>>({});
  const heldHere = !!party[system]?.held;
  const confirmedSessions = useRef(new Set<string>());

  /* ----------------------------- helpers ----------------------------- */

  /** Keeps the same object when nothing changed, so a refused save does not set off another one. */
  const noteParty = useCallback((id: SystemId, next: Partial<PartyStatus>) => {
    setParty((p) => {
      const limit = next.limit === undefined ? (p[id]?.limit ?? null) : next.limit;
      const held = next.held ?? !!p[id]?.held;
      const paid = next.paid === undefined ? (p[id]?.paid ?? null) : next.paid;
      const autobook = next.autobook === undefined ? (p[id]?.autobook ?? null) : next.autobook;
      const same = p[id]?.limit === limit && p[id]?.held === held && p[id]?.paid === paid && p[id]?.autobook === autobook;
      return same ? p : { ...p, [id]: { limit, held, paid, autobook } };
    });
  }, []);
  /** Ask again after a payment or a cancellation. Failing leaves the last answer; the server still decides. */
  const refreshParty = useCallback((id: SystemId) => void api.getRequest(id).then((r) => noteParty(id, r), () => {}), [noteParty]);

  const notify = useCallback((text: string, tone: "ok" | "warn" = "ok") => {
    setToast({ id: Date.now(), text, tone });
  }, []);

  /** A 401 anywhere means the session ended: tell the header and the redirect below takes over. */
  const handleAuthLoss = useCallback((err: unknown) => {
    if (err instanceof ApiRequestError && err.status === 401) {
      announceAuthChange(null);
      return true;
    }
    return false;
  }, []);

  const loadSlots = useCallback(
    (sys: SystemId, signal?: AbortSignal): Promise<SlotsResponse | null> =>
      api.slots(sys, signal).then(
        (res) => {
          setSlotsBy((s) => ({ ...s, [sys]: res }));
          setLoadError(null);
          return res;
        },
        (err: unknown) => {
          if (signal?.aborted || handleAuthLoss(err)) return null;
          setLoadError(err instanceof ApiRequestError ? err.message : t("loadSlotsFail"));
          return null;
        },
      ),
    [handleAuthLoss, t],
  );

  /* ----------------------------- effects ----------------------------- */

  // The people, email and window live on the backend per service.
  useEffect(() => {
    if (!user || requestedFor.current.has(system)) return;
    requestedFor.current.add(system);
    api.getRequest(system).then(
      (r) => {
        setRequestError(null);
        // Someone who just signed up part-way keeps what they typed; it is saved over the empty copy.
        setDrafts((d) => (d[system] ? d : { ...d, [system]: r.request }));
        setSaved((s) => ({ ...s, [system]: r.request }));
        noteParty(system, r);
      },
      (err: unknown) => {
        requestedFor.current.delete(system);
        if (!handleAuthLoss(err)) setRequestError(t("loadReqFail"));
      },
    );
  }, [system, user, handleAuthLoss, t, noteParty]);

  // Slots for the active service, refreshed while the tab is visible.
  useEffect(() => {
    if (!user) return;
    const ctrl = new AbortController();
    void loadSlots(system, ctrl.signal);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void loadSlots(system);
    }, POLL_SLOTS_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void loadSlots(system);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      ctrl.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [system, user, loadSlots]);

  // Guests can go through every step; the account is created at the end, right before paying.
  const guest = !authLoading && !user;
  const guestDefault = useMemo(() => defaultRequest(embassyToday(), ""), []);
  const draft = drafts[system] ?? (guest ? guestDefault : null);
  const savedReq = saved[system] ?? null;
  const windowValid = draft ? validateWindow(draft.window).length === 0 : true;
  const detailsReady = draft ? isComplete(system, draft) : false;
  const accountEmail = accountEmailInput ?? draft?.email ?? "";
  // The step lives in the address, so the browser's Back and Forward move between steps. A step that
  // cannot be shown yet (review without details or consent) falls back to the details step.
  const wanted: Step = params.get("checkout") === "cancel" ? 4 : stepFromUrl(params.get("step"));
  const step: Step = wanted === 4 && !(detailsReady && consent) ? 3 : wanted;

  // Autosave once the window is valid and something changed. People and email may still be a draft.
  useEffect(() => {
    // Half-typed values wait: the server refuses them.
    if (!draft || !savedReq || sameRequest(draft, savedReq) || validateWindow(draft.window).length || !canSaveDraft(draft)) return;
    const timer = setTimeout(() => {
      api.saveRequest(system, draft).then(
        (r) => {
          setSaved((s) => ({ ...s, [system]: draft }));
          noteParty(system, r);
          // Removing people until the payment covers them starts the booking that was held.
          if (heldHere && !r.held) {
            setStartNew(false);
            notify(t("groupReleased"));
          }
        },
        (err: unknown) => {
          if (err instanceof ApiRequestError && err.code.startsWith("group_required_")) {
            noteParty(system, { limit: err.code === "group_required_notify" ? "notify" : "autobook" });
            refreshParty(system);
          } else void handleAuthLoss(err);
        },
      );
    }, 600);
    return () => clearTimeout(timer);
  }, [draft, savedReq, system, handleAuthLoss, heldHere, noteParty, refreshParty, notify, t]);

  // Prefill the optional Telegram phone once the account is known.
  useEffect(() => {
    if (!user) return;
    let alive = true;
    api.loadPhone().then(
      (r) => {
        if (alive && r.phone) setAccountPhone(r.phone);
      },
      () => {
        /* optional field */
      },
    );
    return () => {
      alive = false;
    };
  }, [user]);

  // Follow every pending booking until it succeeds, fails or is cancelled.
  const pending = useMemo(() => {
    const out: { id: string; system: SystemId; slot: string }[] = [];
    for (const sys of SYSTEMS) {
      const response = slotsBy[sys];
      for (const s of response?.slots ?? []) {
        if (s.mine?.status === "pending") out.push({ id: s.mine.bookingId, system: sys, slot: s.slot });
      }
      // A pending booking can outlive its slot row, so follow myBooking too.
      const mine = response?.myBooking;
      if (mine?.status === "pending" && !out.some((p) => p.id === mine.bookingId)) {
        out.push({ id: mine.bookingId, system: sys, slot: mine.slot });
      }
    }
    return out;
  }, [slotsBy]);
  const pendingKey = pending.map((p) => p.id).join(",");

  useEffect(() => {
    if (!pending.length) return;
    const timer = setInterval(() => {
      for (const p of pending) {
        api
          .booking(p.id)
          .then(async (b) => {
            if (b.status === "pending" || announced.current.has(b.id)) return;
            announced.current.add(b.id);
            const fresh = await loadSlots(b.system);
            // The bot looks for another time, or has stopped: show which.
            refreshParty(b.system);
            const depth = fresh?.slots.find((s) => s.slot === b.slot)?.queued ?? 0;
            if (b.status === "booked") {
              notify(t("nBooked", { slot: slotLabel(b.slot), ref: b.reference ?? "" }));
            } else {
              const why = releaseMessage(b.reason);
              if (why) notify(t("nFailed", { why: t(why), slot: slotLabel(b.slot), depth }), "warn");
            }
          })
          .catch(() => {
            /* transient; the next tick retries */
          });
      }
    }, POLL_BOOKING_MS);
    return () => clearInterval(timer);
    // pendingKey captures the identity of `pending` without re-arming on every poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingKey, loadSlots, notify, refreshParty]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5500);
    return () => clearTimeout(t);
  }, [toast]);

  // Prices come from the server, so the UI never hard-codes them.
  useEffect(() => {
    if (plans) return;
    api.plans().then(setPlans, (err: unknown) => {
      if (!handleAuthLoss(err)) notify(t("loadPlansFail"), "warn");
    });
  }, [plans, handleAuthLoss, notify, t]);

  // Alerts bought earlier are still on after a reload or on another device.
  useEffect(() => {
    if (!user) return;
    let alive = true;
    api.alerts().then(
      (r) => {
        if (alive) setAlerts((now) => [...now, ...r.alerts.filter((a) => !now.some((x) => x.system === a.system))]);
      },
      (err: unknown) => void handleAuthLoss(err),
    );
    return () => {
      alive = false;
    };
  }, [user, handleAuthLoss]);

  // Back from Stripe: verify the payment, then show what was bought. Runs once per checkout session.
  const checkoutState = params.get("checkout");
  const sessionId = params.get("session_id");
  useEffect(() => {
    if (!user || !checkoutState) return;
    const clean = (backTo?: Step) => {
      const q = new URLSearchParams(params.toString());
      q.delete("checkout");
      q.delete("session_id");
      q.delete("plan");
      const next = checkoutState === "cancel" ? 4 : backTo;
      if (next) q.set("step", String(next));
      const qs = q.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    };
    if (checkoutState === "cancel") {
      queueMicrotask(() => notify(t("payCancelled"), "warn"));
      clean();
      return;
    }
    if (checkoutState !== "success" || !sessionId || confirmedSessions.current.has(sessionId)) return;
    confirmedSessions.current.add(sessionId);
    queueMicrotask(() => notify(t("payConfirming")));
    api.confirmCheckout(sessionId).then(
      async (res) => {
        refreshParty(res.system);
        if (res.extra) {
          if (res.watching) setStartNew(false);
          notify(t(res.watching ? "groupReleased" : res.plan === "autobook" ? "groupDoneAuto" : "groupDone"));
          clean();
          return;
        }
        if (res.duplicate) {
          setStartNew(false);
          notify(t("payDuplicate"), "warn");
          clean();
          return;
        }
        if (res.held) {
          setPurchases((n) => n + 1);
          notify(res.people ? t("groupHeldAuto", { paid: res.people }) : t("groupHeld"), "warn");
          clean();
          return;
        }
        if (res.alert) {
          const bought = res.alert;
          setAlerts((now) => [bought, ...now.filter((a) => a.system !== bought.system)]);
          choosePlan("notify");
          setStartNew(false);
        }
        if (res.watching) {
          noteParty(res.system, { autobook: "watching" });
          setStartNew(false);
        }
        if (res.booking) {
          setStartNew(false);
          await loadSlots(res.system);
        }
        setPurchases((n) => n + 1);
        notify(t("payConfirmed"));
        clean();
      },
      (err: unknown) => {
        if (handleAuthLoss(err)) return;
        notify(err instanceof ApiRequestError ? err.message : t("payFail"), "warn");
        clean(4);
      },
    );
    // params/pathname/router are only read to rewrite the URL once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, checkoutState, sessionId]);

  // Each step starts at the top, like turning a page.
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [step]);

  /* ----------------------------- derived ----------------------------- */

  // The bot keeps using the last valid window while the draft window is broken.
  const effectiveWindow: BookingWindow | null = draft ? (windowValid ? draft.window : (savedReq?.window ?? null)) : null;
  const guestData = useMemo<SlotsResponse>(() => {
    const today = embassyToday();
    const weeks = SYSTEM_INFO[system].scanWeeks;
    return {
      system,
      timezone: EMBASSY_TZ,
      today,
      scannedUntil: addDays(today, weeks * 7 - 1),
      scanWeeks: weeks,
      generatedAt: new Date().toISOString(),
      slots: [],
      myBooking: null,
    };
  }, [system]);
  const data = slotsBy[system] ?? (guest ? guestData : undefined);

  const view = useMemo<ViewSlot[]>(() => {
    if (!data || !effectiveWindow) return [];
    return data.slots.map((s) => ({ ...s, inWindow: matchesWindow(s.slot, effectiveWindow) }));
  }, [data, effectiveWindow]);

  // No slot picker: the bot books the earliest open slot that fits the window ("As soon as possible" fits all).
  const selectedSlot = useMemo(
    () => view.filter((s) => s.inWindow).sort((x, y) => x.slot.localeCompare(y.slot))[0] ?? null,
    [view],
  );
  const mySlot = useMemo<ViewSlot | null>(() => {
    const mine = data?.myBooking;
    if (!mine) return null;
    const found = data?.slots.find((s) => s.slot === mine.slot);
    return {
      slot: mine.slot,
      freeOnSite: found?.freeOnSite ?? null,
      queued: found?.queued ?? 0,
      mine: {
        bookingId: mine.bookingId,
        status: mine.status,
        reference: mine.reference,
        autobook: mine.autobook,
      },
      inWindow: true,
    };
  }, [data]);
  const showStatus = !!mySlot && !startNew;
  const alertSub = alerts.find((a) => a.system === system) ?? null;
  // The alerts screen is the page for someone who has alerts, unless they asked for automatic booking.
  /** From the server, so a reload or another device shows it too, and nobody is offered to pay again. */
  const paidState = party[system]?.autobook ?? null;
  const showWatching = !showStatus && !startNew && paidState === "watching";
  const showAttention = !showStatus && !startNew && paidState === "attention";
  // The bot and the administrator change this without the page knowing: ask while it can still move on.
  const unsettled = paidState === "watching" || paidState === "attention" || (!!paidState && !mySlot);
  useEffect(() => {
    if (!unsettled) return;
    const timer = setInterval(() => {
      // The slot poll already brings in a new booking; this only asks where the payment stands.
      if (document.visibilityState === "visible") refreshParty(system);
    }, POLL_PARTY_MS);
    return () => clearInterval(timer);
  }, [unsettled, system, refreshParty]);
  const showAlert = !showStatus && !showWatching && !showAttention && !!alertSub && picked !== "autobook" && !startNew && step === 1;
  const autobook = !!mySlot?.mine?.autobook || showWatching;

  // Email is always sent. Telegram is optional, so fetch the stable link when an
  // automatic-booking status is on screen; failure simply hides the optional link.
  useEffect(() => {
    if (!user || !autobook || (!showStatus && !showWatching)) return;
    let alive = true;
    api.telegramLink().then(
      (res) => {
        if (alive) setTelegramUrl(res.url);
      },
      () => {
        /* optional link: leave it hidden */
      },
    );
    return () => {
      alive = false;
    };
  }, [user, autobook, showStatus, showWatching]);

  /* ----------------------------- actions ----------------------------- */

  const chooseSystem = (next: SystemId) => {
    if (next !== system) {
      const q = new URLSearchParams(params.toString());
      if (next === "passport") q.delete("system");
      else q.set("system", next);
      const qs = q.toString();
      setShowDetailErrors(false);
      window.history.replaceState(window.history.state, "", qs ? `${pathname}?${qs}` : pathname);
    }
    setStartNew(false);
    goToStep(2);
  };

  const setDraft = (update: (r: BookingRequest) => BookingRequest) =>
    setDrafts((d) => {
      const current = d[system] ?? (guest ? guestDefault : null);
      return current ? { ...d, [system]: update(current) } : d;
    });

  const goDetails = () => {
    if (!windowValid) return;
    goToStep(3);
  };

  /** Step 3 -> 4, or show what is missing. */
  const limit = party[system]?.limit ?? null;
  // Alerts cover five people; automatic booking covers the people paid for, and a top-up pays for the rest.
  const paidFor = party[system]?.paid ?? null;
  const covered = limit === "autobook" ? (paidFor ?? 0) : GROUP_SIZE;
  const peopleNow = draft?.persons.length ?? 0;
  const needsTopUp = limit && peopleNow > covered ? limit : null;
  const extraPeople = Math.max(1, peopleNow - covered);

  /** Pay the price once more, to go from five people to ten. */
  const payTopUp = async (which: PlanId) => {
    setWorking(true);
    try {
      const checkout = await api.checkout(system, which, null, true, which === "autobook" ? extraPeople : undefined);
      window.location.assign(checkout.url);
    } catch (err) {
      setWorking(false);
      if (!handleAuthLoss(err)) notify(err instanceof ApiRequestError ? err.message : t("payFail"), "warn");
    }
  };

  const goConfirm = () => {
    if (needsTopUp) return;
    if (!detailsReady || !consent) {
      setShowDetailErrors(true);
      setTimeout(() => {
        document.querySelector<HTMLElement>("#details input[aria-invalid='true']")?.focus();
      }, 50);
      return;
    }
    goToStep(4);
  };

  /** Step 4: make sure the backend has the latest request, then send the browser to checkout. */
  const pay = async () => {
    if (!draft || !effectiveWindow) return;
    if (!detailsReady) {
      showStep(3);
      setShowDetailErrors(true);
      return;
    }
    if (!user && (!EMAIL_RE.test(accountEmail.trim()) || accountPassword.length < 8)) {
      setShowAccountErrors(true);
      return;
    }
    setWorking(true);
    try {
      // Guests create their account now, with the contact email they already gave unless they chose another.
      if (!user) {
        announceAuthChange(await api.register(accountEmail.trim(), accountPassword));
        if (accountPhone.trim()) {
          try {
            const saved = await api.savePhone(accountPhone.trim());
            setAccountPhone(saved.phone ?? "");
          } catch {
            /* optional field: never block the payment */
          }
        }
      }
      const req: BookingRequest = windowValid ? draft : { ...draft, window: effectiveWindow };
      if (!savedReq || !sameRequest(req, savedReq)) {
        noteParty(system, await api.saveRequest(system, req));
        setSaved((s) => ({ ...s, [system]: req }));
        setDrafts((d) => ({ ...d, [system]: req }));
      }
      const checkout = await api.checkout(system, plan, plan === "autobook" ? (selectedSlot?.slot ?? null) : null);
      window.location.assign(checkout.url);
      // Stay "working" while the browser leaves for the payment page.
    } catch (err) {
      setWorking(false);
      if (handleAuthLoss(err)) return;
      notify(err instanceof ApiRequestError ? err.message : t("payFail"), "warn");
      if (err instanceof ApiRequestError && err.code.startsWith("group_required_")) {
        noteParty(system, { limit: err.code === "group_required_notify" ? "notify" : "autobook" });
        refreshParty(system);
        showStep(3);
      }
      if (err instanceof ApiRequestError && ["payment_held", "already_paid", "active_booking_exists"].includes(err.code)) refreshParty(system);
      if (err instanceof ApiRequestError && err.code === "incomplete_details") {
        showStep(3);
        setShowDetailErrors(true);
      }
    }
  };

  const cancel = async (bookingId: string) => {
    setWorking(true);
    try {
      announced.current.add(bookingId);
      const b = await api.cancel(bookingId);
      refreshParty(b.system);
      const fresh = await loadSlots(b.system);
      const depth = fresh?.slots.find((s) => s.slot === b.slot)?.queued ?? 0;
      notify(t("nCancelled", { slot: slotLabel(b.slot), depth }));
      setConfirmingCancel(false);
      showStep(1);
    } catch (err) {
      announced.current.delete(bookingId);
      if (!handleAuthLoss(err)) notify(err instanceof ApiRequestError ? err.message : t("cancelFail"), "warn");
    } finally {
      setWorking(false);
    }
  };

  /* ----------------------------- render ----------------------------- */

  if (authLoading) return <BookingFallback />;

  const ready = !!data && !!draft && !!effectiveWindow;
  const inFlow = ready && !showStatus && !showAlert && !showWatching && !showAttention;
  const names = draft?.persons.map((p) => `${p.firstName} ${p.lastName}`.trim()).filter(Boolean).join(", ") ?? "";
  /** A plan's price for the people entered now; the server works out the same from what it saved. */
  const priceFor = (id: PlanId) => {
    const found = plans?.plans.find((p) => p.id === id);
    if (!found) return found;
    // Automatic booking is paid per person; a bought alerts plan needs its price once more, not the price for a large party.
    if (id === "autobook") return { ...found, amountCents: found.amountCents * (needsTopUp === id ? extraPeople : Math.max(1, peopleNow)) };
    return { ...found, amountCents: found.amountCents * (needsTopUp === id ? 1 : groupsFor(draft?.persons.length ?? 1)) };
  };
  const planPrice = priceFor(plan);
  const serviceName = t(system === "passport" ? "svcPassport" : "svcCoordShort");
  const heading = "text-2xl font-bold text-ink sm:text-3xl";
  const topUpText = (which: PlanId | null, held: boolean) =>
    which === "autobook" ? t(held ? "groupHeldAuto" : "groupNeededAuto", { paid: paidFor ?? 0 }) : t(held ? "groupHeld" : "groupNeeded");
  const topUpPrice = (which: PlanId) => {
    const found = plans?.plans.find((p) => p.id === which) ?? { amountCents: 0 };
    return { ...found, amountCents: found.amountCents * (which === "autobook" ? extraPeople : 1) };
  };
  const topUpPanel = (which: PlanId | null, text: string) => (
    <div role="alert" className="mt-3 rounded-xl border border-line-strong bg-surface p-4">
      <p className="text-sm text-ink">{text}</p>
      {which && (
        <button type="button" className="btn btn-primary mt-3" disabled={working || !plans} onClick={() => void payTopUp(which)}>
          {t("groupPay", { price: formatPrice(topUpPrice(which), t("perMonth")) })}
        </button>
      )}
    </div>
  );

  return (
    <div className="mx-auto w-full max-w-5xl px-4 pt-8 pb-28 lg:pb-16">
      <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start lg:gap-14">
        <div className={`min-w-0 max-w-xl ${inFlow ? "" : "mx-auto"}`}>
          {!showStatus && !showAlert && !showWatching && !showAttention && (
            <ol className="mb-8 grid grid-cols-4 gap-2">
              {([1, 2, 3, 4] as const).map((n) => (
                <li key={n} aria-current={n === step ? "step" : undefined}>
                  <span className={`block h-1.5 rounded-full ${n <= step ? "bg-accent" : "bg-line"}`} aria-hidden="true" />
                  <span className={`mt-2 block text-[0.8125rem] ${n === step ? "font-semibold text-ink" : "text-muted"}`}>
                    {t(STEP_KEYS[n])}
                  </span>
                </li>
              ))}
            </ol>
          )}

          {/* On every step: a failed load must never leave the page empty. */}
          {(loadError || requestError) && !ready && (
            <div role="alert" className="border-l-4 border-hot py-1 pl-4">
              <p className="flex items-center gap-2 font-semibold text-hot">
                <AlertTriangle className="size-4" aria-hidden="true" /> {t("cantReach")}
              </p>
              <p className="mt-1 text-sm text-ink-2">{requestError ?? loadError}</p>
              <button type="button" className="btn btn-ghost mt-3" onClick={() => window.location.reload()}>
                {t("tryAgain")}
              </button>
            </div>
          )}

          {!ready && !loadError && !requestError && <SlotListSkeleton />}

          {/* Paid for, but not started: shown whatever else is on screen. */}
          {ready && heldHere && <div className="mb-6">{topUpPanel(limit, topUpText(limit, true))}</div>}

          {/* Alerts stay visible beside a booking or the form, so neither hides the other. */}
          {ready && alertSub && !showAlert && <AlertNotice alert={alertSub} />}

          {ready && showStatus && mySlot && draft && (
            <StatusCard
              system={system}
              slot={mySlot}
              people={draft.persons.length}
              email={draft.email}
              telegramUrl={telegramUrl}
              autobook={!!mySlot.mine?.autobook}
              phone={accountPhone}
              onPhoneChange={setAccountPhone}
              working={working}
              confirming={confirmingCancel}
              onAskCancel={() => setConfirmingCancel(true)}
              onKeep={() => setConfirmingCancel(false)}
              onCancel={() => mySlot.mine && void cancel(mySlot.mine.bookingId)}
              onAnother={() => {
                setStartNew(true);
                showStep(1);
              }}
            />
          )}

          {ready && showAlert && alertSub && (
            <AlertCard
              alert={alertSub}
              onAnother={() => {
                choosePlan("autobook");
                setStartNew(true);
                showStep(1);
              }}
            />
          )}

          {ready && showWatching && (
            <WatchingCard
              telegramUrl={telegramUrl}
              autobook
              phone={accountPhone}
              onPhoneChange={setAccountPhone}
              onEdit={() => {
                setStartNew(true);
                showStep(2);
              }}
              onAnother={() => {
                setStartNew(true);
                showStep(1);
              }}
            />
          )}

          {ready && showAttention && (
            <AttentionCard
              onEdit={() => {
                setStartNew(true);
                showStep(3);
              }}
            />
          )}

          {inFlow && step === 1 && (
            <>
              <h1 className={heading}>{t("whatNeed")}</h1>
              <div className="mt-6 flex flex-col gap-3">
                {SYSTEMS.map((id) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={system === id}
                    onClick={() => chooseSystem(id)}
                    className="flex min-h-20 items-center gap-4 rounded-xl border border-line-strong bg-surface p-4 text-left transition-colors hover:border-accent hover:bg-accent-soft aria-pressed:border-accent aria-pressed:bg-accent-soft"
                  >
                    {/* The artwork already has its own colours and shape, so it sits on the card without a box. */}
                    <Image
                      src={id === "passport" ? "/icons/passport-id.svg" : "/icons/coordination-number.svg"}
                      alt=""
                      width={56}
                      height={56}
                      unoptimized
                      className="size-14 flex-none"
                    />
                    <span className="min-w-0">
                      <span className="block font-semibold text-ink">{t(id === "passport" ? "svcPassport" : "svcCoord")}</span>
                      <span className="mt-0.5 block text-sm text-muted">{t(id === "passport" ? "passportDesc" : "coordDesc")}</span>
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}

          {inFlow && step === 2 && data && draft && (
            <>
              <h1 className={heading}>{t("chooseDateTime")}</h1>
              <div className="mt-5">
                <WindowEditor
                  value={draft.window}
                  today={data.today}
                  horizon={data.scannedUntil}
                  onChange={(window) => setDraft((r) => ({ ...r, window }))}
                />
              </div>
              <StepButtons onBack={() => goBackToStep(1)} onNext={goDetails} nextDisabled={!windowValid} />
            </>
          )}

          {inFlow && step === 3 && draft && (
            <div id="details">
              <ApplicantsEditor
                key={system}
                system={system}
                persons={draft.persons}
                email={draft.email}
                showAll={showDetailErrors}
                onChange={({ persons, email }) => setDraft((r) => ({ ...r, persons, email }))}
              />
              <p className="mt-2 text-[0.8125rem] text-muted">{t("groupNote")}</p>
              {needsTopUp && !heldHere && topUpPanel(needsTopUp, topUpText(needsTopUp, false))}
              <label className="mt-5 flex cursor-pointer items-start gap-3 text-sm text-ink-2">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(e) => setConsent(e.target.checked)}
                  aria-invalid={showDetailErrors && !consent}
                  className="mt-0.5 size-5 flex-none accent-[#006aa7]"
                />
                <span>
                  {t("gdpr")}{" "}
                  <Link href="/privacy" target="_blank" className="font-semibold text-accent underline-offset-2 hover:underline">
                    {t("navPrivacy")}
                  </Link>{" "}
                  {t("gdprAnd")}{" "}
                  <Link href="/terms" target="_blank" className="font-semibold text-accent underline-offset-2 hover:underline">
                    {t("navTerms")}
                  </Link>
                  .
                </span>
              </label>
              {showDetailErrors && !consent && (
                <p role="alert" className="mt-1.5 text-[0.8125rem] text-hot">
                  {t("tickBox")}
                </p>
              )}
              <StepButtons onBack={() => goBackToStep(2)} onNext={goConfirm} />
            </div>
          )}

          {inFlow && step === 4 && draft && (
            <>
              <h1 className={heading}>{t(plan === "notify" ? "reviewAlerts" : "reviewBooking")}</h1>
              {/* On wide screens the summary beside the form already shows this. */}
              <dl className="mt-4 divide-y divide-line text-sm lg:hidden">
                <Row label={t("rowService")} value={serviceName} />
                <Row label={t("rowDates")} value={describeWindow(draft.window, lang)} />
                <Row label={t("rowName")} value={names || t("nameMissing")} />
                <Row label={t("rowEmail")} value={draft.email} />
                <Row label={t("rowApplicants")} value={String(draft.persons.length)} />
              </dl>

              <div role="radiogroup" aria-label={t("planTitle")} className="mt-6 divide-y divide-line border-y border-line">
                {(["autobook", "notify"] as const).map((id) => {
                  const on = plan === id;
                  const price = priceFor(id);
                  return (
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => choosePlan(id)}
                      className="flex w-full min-w-0 items-start gap-3 py-4 text-left"
                    >
                      <span
                        aria-hidden="true"
                        className={`mt-0.5 grid size-5 flex-none place-items-center rounded-full border-2 ${
                          on ? "border-accent bg-accent text-[var(--on-accent)]" : "border-line-strong"
                        }`}
                      >
                        {on && <Check className="size-3" strokeWidth={3} />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline justify-between gap-3">
                          <span className="flex items-center gap-1.5 font-semibold text-ink">
                            {id === "autobook" ? (
                              <Bot className="size-4 flex-none text-accent" aria-hidden="true" />
                            ) : (
                              <BellRing className="size-4 flex-none text-accent" aria-hidden="true" />
                            )}
                            {t(id === "autobook" ? "planAutoName" : "planNotifyName")}
                          </span>
                          <span className="font-mono text-sm font-semibold text-ink tabular">{price ? formatPrice(price, t("perMonth")) : "…"}</span>
                        </span>
                        <span className="mt-1 block text-[0.8125rem] text-muted">
                          {t(id === "autobook" ? "planAutoDesc" : "planNotifyDesc")}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              {guest && (
                <div className="mt-6">
                  <p className="font-semibold text-ink">{t("accountTitle")}</p>
                  <div className="mt-3 space-y-3">
                    <div>
                      <label htmlFor="acct-email" className="mb-1.5 block text-sm font-medium text-ink-2">{t("accountEmail")}</label>
                      <input
                        id="acct-email"
                        className="field"
                        type="email"
                        inputMode="email"
                        autoComplete="email"
                        maxLength={200}
                        autoCapitalize="none"
                        spellCheck={false}
                        value={accountEmail}
                        onChange={(e) => setAccountEmailInput(e.target.value)}
                        aria-invalid={showAccountErrors && !EMAIL_RE.test(accountEmail.trim())}
                      />
                      {showAccountErrors && !EMAIL_RE.test(accountEmail.trim()) && (
                        <p role="alert" className="mt-1.5 text-[0.8125rem] text-hot">{t(accountEmail.trim() ? "errEmailInvalid" : "errAccountEmail")}</p>
                      )}
                    </div>
                    <div>
                      <label htmlFor="acct-phone" className="mb-1.5 block text-sm font-medium text-ink-2">{t("phoneOptional")}</label>
                      <input
                        id="acct-phone"
                        className="field"
                        type="tel"
                        inputMode="tel"
                        autoComplete="tel"
                        value={accountPhone}
                        onChange={(e) => setAccountPhone(e.target.value)}
                        placeholder="+44 7700 900123"
                        maxLength={20}
                      />
                      <p className="mt-1.5 text-[0.8125rem] text-muted">{t("telegramPhoneHint")}</p>
                    </div>
                    <div>
                      <label htmlFor="acct-pass" className="mb-1.5 block text-sm font-medium text-ink-2">{t("password")}</label>
                      <div className="relative">
                        <input
                          id="acct-pass"
                          className="field pr-12"
                          type={showPassword ? "text" : "password"}
                          autoComplete="new-password"
                          maxLength={200}
                          value={accountPassword}
                          onChange={(e) => setAccountPassword(e.target.value)}
                          aria-invalid={showAccountErrors && accountPassword.length < 8}
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassword((s) => !s)}
                          aria-label={showPassword ? t("hidePassword") : t("showPassword")}
                          aria-pressed={showPassword}
                          className="absolute top-0 right-0 grid size-11 place-items-center text-muted hover:text-ink"
                        >
                          {showPassword ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
                        </button>
                      </div>
                      {showAccountErrors && accountPassword.length < 8 && (
                        <p role="alert" className="mt-1.5 text-[0.8125rem] text-hot">{t("errPassword8")}</p>
                      )}
                    </div>
                  </div>
                  <p className="mt-2 text-sm text-ink-2">
                    {t("haveAccount")}{" "}
                    <Link
                      href={`/login?next=${encodeURIComponent(`/booking?system=${system}&plan=${plan}`)}`}
                      className="inline-flex min-h-11 items-center font-semibold text-accent hover:text-accent-ink"
                    >
                      {t("signIn")}
                    </Link>
                  </p>
                </div>
              )}
              {plan === "autobook" && paidState && !heldHere && (
                <div className="mt-3">
                  <p role="status" className="text-sm font-medium text-ink-2">{t(mySlot ? "autobookExists" : "autobookPaid")}</p>
                  {(mySlot || paidState === "watching" || paidState === "attention") && (
                    <button type="button" className="btn btn-ghost mt-3" onClick={() => setStartNew(false)}>
                      {t("showBooking")}
                    </button>
                  )}
                </div>
              )}
              {plan === "notify" && alertSub && (
                <p role="status" className="mt-3 text-sm font-medium text-ink-2">{t("alertsAlready")}</p>
              )}
              {plans && !plans.demo && (
                <p className="mt-3 flex items-start gap-1.5 text-xs text-muted">
                  <CreditCard className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
                  {t("securePay")}
                </p>
              )}
              {needsTopUp && !heldHere && topUpPanel(needsTopUp, topUpText(needsTopUp, false))}
              <StepButtons
                onBack={() => goBackToStep(3)}
                onNext={() => void pay()}
                nextLabel={plans ? t(guest ? "payAccount" : plan === "autobook" ? "payAuto" : "payNotify", { price: formatPrice(planPrice ?? { amountCents: 0 }, t("perMonth")) }) : t("next")}
                nextBusy={working}
                nextDisabled={working || !plans || (plan === "notify" && !!alertSub) || !!needsTopUp || (!!paidState && plan === "autobook")}
              />
            </>
          )}

          {user && <SupportBox system={system} startOpen={params.get("support") === "1"} />}
          {!authLoading && !user && params.get("support") === "1" && <SupportSignIn />}
          {!authLoading && <FeedbackBox key={`${user?.id ?? "guest"}:${purchases}`} signedIn={!!user} startOpen={params.get("feedback") === "1"} />}
        </div>

        {/* The summary beside the form, like a receipt that fills in as you go. */}
        {inFlow && draft && (
          <aside aria-label={t(plan === "notify" ? "summaryTitleAlerts" : "summaryTitle")} className="hidden lg:block">
            <div className="sticky top-24 rounded-2xl border border-line bg-surface p-6">
              <h2 className="text-lg font-bold text-ink">{t(plan === "notify" ? "summaryTitleAlerts" : "summaryTitle")}</h2>
              <dl className="mt-4 space-y-4 text-[0.9375rem]">
                <SummaryItem label={t("rowService")} value={serviceName} />
                <SummaryItem label={t("rowDates")} value={describeWindow(draft.window, lang)} />
                <SummaryItem label={t("rowName")} value={names || t("nameMissing")} dim={!names} />
                {draft.email && <SummaryItem label={t("rowEmail")} value={draft.email} />}
              </dl>
              <div className="mt-5 flex items-baseline justify-between gap-3 border-t border-line pt-5">
                <span className="text-muted">{t(plan === "autobook" ? "planAutoName" : "planNotifyName")}</span>
                <span className="text-2xl font-bold text-ink tabular">{planPrice ? formatPrice(planPrice, t("perMonth")) : "…"}</span>
              </div>
            </div>
          </aside>
        )}
      </div>

      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-24 z-50 flex justify-center px-4">
        {toast && (
          <p
            key={toast.id}
            className={`animate-rise pointer-events-auto flex max-w-md items-center gap-2.5 rounded-xl px-4 py-3 text-sm shadow-lg ${
              toast.tone === "warn" ? "bg-hot text-on-hot" : "bg-ink text-paper"
            }`}
          >
            {toast.text}
          </p>
        )}
      </div>
    </div>
  );
}

function SummaryItem({ label, value, dim }: { label: string; value: string; dim?: boolean }) {
  return (
    <div>
      <dt className="text-sm text-muted">{label}</dt>
      <dd className={`mt-0.5 font-medium break-words ${dim ? "text-muted" : "text-ink"}`}>{value}</dd>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-3">
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 text-right font-medium break-words text-ink">{value}</dd>
    </div>
  );
}

function StepButtons({
  onBack,
  onNext,
  nextLabel,
  nextDisabled,
  nextBusy,
}: {
  onBack: () => void;
  onNext: () => void;
  nextLabel?: string;
  nextDisabled?: boolean;
  nextBusy?: boolean;
}) {
  const { t } = useI18n();
  const label = nextLabel ?? t("next");
  return (
    // Fixed to the bottom of the screen so the next action is always in reach, like a native app.
    <div data-fixed-bar className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_-8px_rgb(10_10_10/0.18)] lg:static lg:mt-8 lg:border-0 lg:bg-transparent lg:p-0 lg:shadow-none">
      <div className="mx-auto flex max-w-md gap-3 lg:mx-0 lg:max-w-none">
      <button type="button" className="btn btn-ghost flex-none border-accent px-6 text-accent" onClick={onBack}>
        {t("back")}
      </button>
      <button type="button" className="btn btn-primary group flex-1 lg:flex-none lg:px-8" disabled={nextDisabled} onClick={onNext}>
        {nextBusy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
        {nextBusy ? t("queuing") : label}
        {!nextBusy && nextLabel === undefined && (
          <ArrowRight className="size-4 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden="true" />
        )}
      </button>
      </div>
    </div>
  );
}

/** Optional phone field used by the Telegram bot to link a paying customer's chat. */
function TelegramPhoneField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle");

  const save = async () => {
    setState("saving");
    try {
      const res = await api.savePhone(value.trim() || null);
      onChange(res.phone ?? "");
      setState("saved");
    } catch {
      setState("error");
    }
  };

  return (
    <div className="mt-5 text-left">
      <label htmlFor="tg-phone" className="mb-1.5 block text-sm font-medium text-ink-2">
        {t("phoneOptional")}
      </label>
      <div className="flex gap-2">
        <input
          id="tg-phone"
          className="field"
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            setState("idle");
          }}
          placeholder="+44 7700 900123"
          maxLength={20}
        />
        <button
          type="button"
          className="btn btn-ghost flex-none border-accent-line px-4 text-accent-line"
          disabled={state === "saving"}
          onClick={() => void save()}
        >
          {t("savePhone")}
        </button>
      </div>
      <p className="mt-1.5 text-[0.8125rem] text-muted">{t("telegramPhoneHint")}</p>
      {state === "saved" && <p className="mt-1.5 text-[0.8125rem] text-accent-line">{t("phoneSaved")}</p>}
      {state === "error" && (
        <p role="alert" className="mt-1.5 text-[0.8125rem] text-hot">
          {t("phoneError")}
        </p>
      )}
    </div>
  );
}

/** What the person sees once they hold a place: in the queue, or booked. */
function StatusCard({
  system,
  slot,
  people,
  email,
  telegramUrl,
  autobook,
  phone,
  onPhoneChange,
  working,
  confirming,
  onAskCancel,
  onKeep,
  onCancel,
  onAnother,
}: {
  system: SystemId;
  slot: ViewSlot;
  people: number;
  email: string;
  telegramUrl: string | null;
  autobook: boolean;
  phone: string;
  onPhoneChange: (value: string) => void;
  working: boolean;
  confirming: boolean;
  onAskCancel: () => void;
  onKeep: () => void;
  onCancel: () => void;
  onAnother: () => void;
}) {
  const { t, lang } = useI18n();
  const booked = slot.mine?.status === "booked";
  const ahead = Math.max(slot.queued - 1, 0);
  return (
    <div className="text-center">
      <span
        className={`mx-auto grid size-14 place-items-center rounded-full ${booked ? "bg-[#fecc02] text-[#0b2a3c]" : "border-2 border-accent text-accent-line"}`}
        aria-hidden="true"
      >
        {booked ? <Check className="size-7" strokeWidth={3} /> : <Loader2 className="size-6 animate-spin" />}
      </span>
      <h1 className="mt-4 text-2xl font-semibold text-ink">
        {t(booked ? "bookedTitle" : "queueTitle")}
      </h1>
      {booked ? (
        <>
          <p className="mt-2 text-sm text-muted">{t("bookingNumber")}</p>
          <p className="mx-auto mt-2 w-fit rounded-lg bg-surface-2 px-5 py-2.5 font-mono text-lg font-semibold tracking-wider text-ink">
            {slot.mine?.reference ?? t("refPending")}
          </p>
        </>
      ) : (
        <p className="mt-2 text-sm text-muted" aria-live="polite">
          {ahead === 0 ? t("nobodyAhead") : ahead === 1 ? t("oneAhead") : t("manyAhead", { n: ahead })}
        </p>
      )}

      <dl className="mt-5 divide-y divide-line-2 text-left text-sm">
        <Row label={t("rowService")} value={t(system === "passport" ? "svcPassport" : "svcCoordShort")} />
        <Row label={t("dateLabel")} value={formatDayLong(dayOf(slot.slot), LOCALES[lang])} />
        <Row label={t("timeLabel")} value={clockOf(slot.slot)} />
        <Row label={t("rowApplicants")} value={String(people)} />
        <Row label={t("rowEmail")} value={email} />
      </dl>

      {autobook && telegramUrl && <TelegramConnect url={telegramUrl} label={t("telegramAlso")} note={t("emailAlways")} />}

      <TelegramPhoneField value={phone} onChange={onPhoneChange} />

      <EmbassyNotice />

      {confirming ? (
        <div className="mt-5 flex gap-3">
          <button type="button" className="btn btn-ghost flex-1 border-accent-line text-accent-line" onClick={onKeep}>
            {t("keepIt")}
          </button>
          <button type="button" className="btn btn-danger-solid flex-1" disabled={working} onClick={onCancel}>
            {working && <Loader2 className="size-4 animate-spin" aria-hidden="true" />} {t("yesCancel")}
          </button>
        </div>
      ) : (
        <div className="mt-5 flex gap-3">
          <button type="button" className="btn btn-ghost flex-1 border-accent-line text-accent-line" onClick={onAnother}>
            {t("bookAnother")}
          </button>
          <button type="button" className="btn btn-danger flex-1" onClick={onAskCancel}>
            {t(booked ? "cancelBooking" : "leaveQueue")}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * One-tap Telegram connect: a big button for phones, plus a QR code on larger screens
 * because most people pay on a laptop but have Telegram on their phone.
 */
function TelegramConnect({ url, label, note }: { url: string; label: string; note?: string }) {
  const { t } = useI18n();
  return (
    <div className="mt-5">
      <a href={url} target="_blank" rel="noopener" className="btn btn-primary w-full">
        {label} <ArrowRight className="size-4" aria-hidden="true" />
      </a>
      <div className="mt-4 hidden flex-col items-center gap-2 sm:flex">
        <div className="rounded-lg bg-white p-3">
          <QRCodeSVG value={url} size={136} marginSize={0} title={t("telegramScan")} />
        </div>
        <p className="text-[0.8125rem] text-muted">{t("telegramScan")}</p>
      </div>
      {note && <p className="mt-3 text-[0.8125rem] text-muted">{note}</p>}
    </div>
  );
}

/** Shown on every confirmation screen: the embassy's own page has the current visiting information. */
function EmbassyNotice() {
  const { t } = useI18n();
  return (
    <p className="mt-5 flex items-start gap-2 border-t border-line pt-5 text-left text-sm text-ink-2">
      <Info className="mt-0.5 size-4 flex-none text-accent" aria-hidden="true" />
      <span>
        {t("embassyBefore")}
        <a
          href={site.embassyUrl}
          target="_blank"
          rel="noopener"
          className="font-semibold text-accent underline underline-offset-2 hover:text-accent-ink"
        >
          {t("embassyLink")}
        </a>
        {t("embassyAfter")}
      </span>
    </p>
  );
}

/** Shown after automatic booking is paid but no slot fits yet. */
function WatchingCard({
  onEdit,
  onAnother,
  telegramUrl,
  autobook,
  phone,
  onPhoneChange,
}: {
  onEdit: () => void;
  onAnother: () => void;
  telegramUrl: string | null;
  autobook: boolean;
  phone: string;
  onPhoneChange: (value: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="text-center">
      <span className="mx-auto grid size-14 place-items-center rounded-full border-2 border-accent text-accent-line" aria-hidden="true">
        <Bot className="size-7" />
      </span>
      <h1 className="mt-4 text-2xl font-semibold text-ink">{t("watchingTitle")}</h1>
      <p className="mt-2 text-sm text-muted">{t("watchingBody")}</p>
      {autobook && telegramUrl && <TelegramConnect url={telegramUrl} label={t("telegramAlso")} note={t("emailAlways")} />}
      <TelegramPhoneField value={phone} onChange={onPhoneChange} />
      <EmbassyNotice />
      <div className="mt-5 flex gap-3">
        <button type="button" className="btn btn-ghost flex-1 border-accent-line text-accent-line" onClick={onEdit}>
          {t("editDetails")}
        </button>
        <button type="button" className="btn btn-ghost flex-1 border-accent-line text-accent-line" onClick={onAnother}>
          {t("bookAnother")}
        </button>
      </div>
    </div>
  );
}

/** Shown when the bot gave up: the payment stands, and support starts it again from the admin panel. */
function AttentionCard({ onEdit }: { onEdit: () => void }) {
  const { t } = useI18n();
  return (
    <div className="text-center">
      <span className="mx-auto grid size-14 place-items-center rounded-full border-2 border-hot text-hot" aria-hidden="true">
        <AlertTriangle className="size-7" />
      </span>
      <h1 className="mt-4 text-2xl font-semibold text-ink">{t("attentionTitle")}</h1>
      <p className="mt-2 text-sm text-ink-2">{t("attentionBody")}</p>
      <button type="button" className="btn btn-primary mt-5 w-full" onClick={onEdit}>
        {t("editDetails")}
      </button>
    </div>
  );
}

/** One line saying alerts are on, with the way to connect Telegram if that is still to do. */
function AlertNotice({ alert }: { alert: AlertSubscription }) {
  const { t } = useI18n();
  return (
    <div className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
      <BellRing className="size-4 flex-none text-accent" aria-hidden="true" />
      <span className="font-semibold text-ink">{t("alertsTitle")}</span>
      {!alert.linked && alert.telegramUrl && (
        <a href={alert.telegramUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center font-semibold text-accent underline underline-offset-2">
          {t("openTelegram")}
        </a>
      )}
    </div>
  );
}

/** The page for a customer with Telegram alerts. */
function AlertCard({ alert, onAnother }: { alert: AlertSubscription; onAnother: () => void }) {
  const { t } = useI18n();
  return (
    <div className="text-center">
      <span className="mx-auto grid size-14 place-items-center rounded-full bg-[#fecc02] text-[#0b2a3c]" aria-hidden="true">
        <BellRing className="size-7" />
      </span>
      <h1 className="mt-4 text-2xl font-semibold text-ink">{t("alertsTitle")}</h1>
      <p className="mt-2 text-sm text-muted">
        {t(alert.linked ? "alertsLinked" : alert.telegramUrl ? "alertsBody" : "alertsNoBot")}
      </p>
      {!alert.linked && alert.telegramUrl && <TelegramConnect url={alert.telegramUrl} label={t("openTelegram")} />}
      <EmbassyNotice />
      <button type="button" className="btn btn-ghost mt-5 w-full border-accent-line text-accent-line" onClick={onAnother}>
        {t("alertsAddBooking")}
      </button>
    </div>
  );
}

export function BookingFallback() {
  return (
    <div className="mx-auto w-full max-w-md px-4 pt-6 pb-16" aria-busy="true">
      <div className="rounded-2xl border border-line bg-surface p-5">
        <SlotListSkeleton />
      </div>
    </div>
  );
}
