import type { TranslationKey } from "./i18n/translations";
import { MAX_PERSONS, SYSTEM_INFO, type BookingRequest, type Person, type SystemId } from "./types";

/**
 * Applicant rules per service:
 *  - passport / ID : first name, last name, personal (security) number
 *  - coordination_number : first name, last name, phone number
 *  - both          : one contact email for the whole submission
 * A personal number is not a phone number, so the two are separate fields.
 */

/** Plain ASCII addresses only: no quotes, spaces, "?" or "&", so an email can never carry extra mailto or header content. */
export const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
/**
 * A Swedish personal or coordination number: a birth date (YYMMDD or YYYYMMDD) and four digits.
 * A coordination number has 60 added to the day. The check digit is not verified, as a few real
 * numbers do not pass it.
 */
export const PERSONAL_NUMBER_RE = /^(?:(?:18|19|20)\d{2}|\d{2})(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]|6[1-9]|[78]\d|9[01])[-+ ]?\d{4}$/;
export const PHONE_RE = /^\+?[0-9][0-9 ()\-]{6,22}$/;
export const NAME_RE = /^[\p{L}][\p{L}\p{M}'’ .\-]{0,59}$/u;

export interface ApplicantIssue {
  /** e.g. "persons.0.firstName", "persons.1.phone", "email" */
  field: string;
  /** English text for API errors; the UI translates `key` instead. */
  message: string;
  key?: TranslationKey;
  vars?: Record<string, string | number>;
}

export function emptyPerson(): Person {
  return { firstName: "", lastName: "", personalNumber: "", phone: "" };
}

export function validatePerson(system: SystemId, p: Person, i: number): ApplicantIssue[] {
  const issues: ApplicantIssue[] = [];
  const add = (name: keyof Person, message: string, key: TranslationKey) =>
    issues.push({ field: `persons.${i}.${name}`, message, key });

  if (!p.firstName.trim()) add("firstName", "Enter a first name.", "errFirstName");
  else if (!NAME_RE.test(p.firstName.trim())) add("firstName", "The first name has characters we can't accept.", "errFirstNameChars");

  if (!p.lastName.trim()) add("lastName", "Enter a last name.", "errLastName");
  else if (!NAME_RE.test(p.lastName.trim())) add("lastName", "The last name has characters we can't accept.", "errLastNameChars");

  if (SYSTEM_INFO[system].identifier === "personalNumber") {
    if (!p.personalNumber.trim()) add("personalNumber", "Enter a personal (security) number.", "errPersonal");
    else if (!PERSONAL_NUMBER_RE.test(p.personalNumber.trim())) {
      add("personalNumber", "Start with the birth date (YYYYMMDD), then four digits.", "errPersonalDate");
    }
  } else if (!p.phone.trim()) {
    add("phone", "Enter a phone number.", "errPhone");
  } else if (!PHONE_RE.test(p.phone.trim())) {
    add("phone", "Enter a phone number such as +44 7700 900123.", "errPhoneFmt");
  }
  return issues;
}

export function validateApplicants(system: SystemId, persons: Person[], email: string): ApplicantIssue[] {
  const issues: ApplicantIssue[] = [];
  if (persons.length < 1 || persons.length > MAX_PERSONS) {
    issues.push({ field: "persons", message: `Choose between 1 and ${MAX_PERSONS} people.`, key: "errPersons", vars: { n: MAX_PERSONS } });
  }
  persons.forEach((p, i) => issues.push(...validatePerson(system, p, i)));
  if (!email.trim()) issues.push({ field: "email", message: "Enter a contact email.", key: "errEmail" });
  else if (!EMAIL_RE.test(email.trim())) issues.push({ field: "email", message: "Enter a valid email address.", key: "errEmailInvalid" });
  return issues;
}

/**
 * Whether a half-filled form can be stored: empty fields are fine, anything typed must be well formed.
 * The server applies the same rule, so saving earlier would only be refused.
 */
export function canSaveDraft(r: Pick<BookingRequest, "persons" | "email">): boolean {
  const ok = (value: string, re: RegExp) => !value.trim() || re.test(value.trim());
  return (
    ok(r.email, EMAIL_RE) &&
    r.persons.every((p) => ok(p.firstName, NAME_RE) && ok(p.lastName, NAME_RE) && ok(p.personalNumber, PERSONAL_NUMBER_RE) && ok(p.phone, PHONE_RE))
  );
}

export function isComplete(system: SystemId, r: Pick<BookingRequest, "persons" | "email">): boolean {
  return validateApplicants(system, r.persons, r.email).length === 0;
}
