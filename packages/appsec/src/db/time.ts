import { GitLibError } from "@gitlib/core";

export class AppsecTimeError extends GitLibError {}

/**
 * The one form appsec stores times in: ISO-8601 UTC with milliseconds, as `Date#toISOString` writes it
 * (`2026-12-14T09:30:00.000Z`). Every stored time has exactly this shape, so comparing them as text compares them
 * as times. Migrations use it in `CHECK (column GLOB ...)`.
 */
export const ISO_TIME_GLOB =
  "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z";

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * `value` as a stored time. Accepts a `Date` or anything `Date` parses (`2026-12-01`, `2026-12-01T10:00:00+02:00`).
 * Always go through this before comparing with a stored time: `2026-12-01T10:00:00Z` sorts after
 * `2026-12-01T10:00:00.500Z` as text.
 */
export function isoTime(value: Date | string): string {
  const date = typeof value === "string" ? new Date(value) : value;
  const time = date.getTime();
  if (Number.isNaN(time)) throw new AppsecTimeError(`Not a time: ${JSON.stringify(String(value))}.`);
  const text = date.toISOString();
  if (!ISO_TIME.test(text)) throw new AppsecTimeError(`${text} is outside the years 0000 to 9999 that appsec can store.`);
  return text;
}

/**
 * The recorded time for a new recording: the clock's time, unless that is not after the newest recording, in which
 * case 1 ms after it. So recorded times only ever increase, even when the machine's clock steps back. Called inside
 * the `BEGIN IMMEDIATE` transaction that writes the recording, so two writers cannot both read the same newest time.
 */
export function nextRecordedAt(now: Date, newest: string | null): string {
  const candidate = isoTime(now);
  if (newest === null || candidate > newest) return candidate;
  return isoTime(new Date(Date.parse(newest) + 1));
}
