import type { TranslationKey } from "./i18n/translations";

/**
 * Why a booking was released, as the website and the Python bots write it. The column is plain text and
 * the bots can add reasons, so an unknown one is treated as a failure, never as the customer's or a taken slot.
 */
const MESSAGES: Record<string, TranslationKey | null> = {
  slot_gone: "whyGone",
  timed_out: "whyTimeout",
  details_rejected: "whyDetails",
  // Nothing went wrong: the customer or an operator stopped it, another booking won, or the bot only practised.
  cancelled: null,
  superseded: null,
  rehearsal: null,
};

/** The text that tells the customer why the booking failed, or null when nothing failed. */
export const releaseMessage = (reason: string | null): TranslationKey | null => {
  const known = reason === null ? undefined : MESSAGES[reason];
  return known === undefined ? "whyFailed" : known;
};

const LABELS: Record<string, string> = {
  slot_gone: "Time was taken",
  timed_out: "Timed out",
  cancelled: "Cancelled",
  superseded: "Replaced by another booking",
  rehearsal: "Practice run",
};

/** The same for an administrator. `failed` marks the ones that need a look. */
export const releaseLabel = (reason: string | null): { label: string; failed: boolean } => {
  const label = reason === null ? undefined : LABELS[reason];
  if (label) return { label, failed: false };
  return { label: reason === "details_rejected" ? "Details refused" : "Could not be booked", failed: true };
};
