/**
 * Value types for the S7 date and time getters and setters.
 */

/** A calendar date and time of day with nanosecond precision, free of any time zone. */
export interface S7DateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** Nanoseconds within the second, 0..999999999. */
  nanosecond: number;
}

/** Whether YEAR is a leap year in the proleptic Gregorian calendar. */
export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Days in a month of a year. */
export function daysInMonth(year: number, month: number): number {
  return [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/** Throw a RangeError unless the fields form a valid date and time, as Python's datetime() does. */
export function checkDateTime(t: S7DateTime): void {
  if (!(Number.isInteger(t.year) && t.year >= 1 && t.year <= 9999))
    throw new RangeError(`year ${t.year} is out of range`);
  if (!(Number.isInteger(t.month) && t.month >= 1 && t.month <= 12)) throw new RangeError("month must be in 1..12");
  if (!(Number.isInteger(t.day) && t.day >= 1 && t.day <= daysInMonth(t.year, t.month)))
    throw new RangeError("day is out of range for month");
  if (!(Number.isInteger(t.hour) && t.hour >= 0 && t.hour <= 23)) throw new RangeError("hour must be in 0..23");
  if (!(Number.isInteger(t.minute) && t.minute >= 0 && t.minute <= 59)) throw new RangeError("minute must be in 0..59");
  if (!(Number.isInteger(t.second) && t.second >= 0 && t.second <= 59)) throw new RangeError("second must be in 0..59");
  if (!(Number.isInteger(t.nanosecond) && t.nanosecond >= 0 && t.nanosecond <= 999999999))
    throw new RangeError("nanosecond must be in 0..999999999");
}

/** Days from 0001-01-01 to a date (proleptic Gregorian), as Python's date.toordinal() - 1. */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = (month + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468 + 719162;
}

/** The date a number of days after 0001-01-01. */
export function civilFromDays(days: number): { year: number; month: number; day: number } {
  const z = days - 719162 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: month <= 2 ? y + 1 : y, month, day };
}

/** ISO weekday (Monday 1 .. Sunday 7). */
export function isoWeekday(year: number, month: number, day: number): number {
  return (((daysFromCivil(year, month, day) % 7) + 7) % 7) + 1;
}

/** The S7 weekday (Sunday 1 .. Saturday 7) of a date. */
export function s7Weekday(year: number, month: number, day: number): number {
  return (isoWeekday(year, month, day) % 7) + 1;
}

const EPOCH_DAYS = daysFromCivil(1970, 1, 1);
const NS_PER_DAY = 86_400_000_000_000n;

/** Nanoseconds since 1970-01-01T00:00:00 of a date and time (no time zone). */
export function toEpochNanoseconds(t: S7DateTime): bigint {
  const days = BigInt(daysFromCivil(t.year, t.month, t.day) - EPOCH_DAYS);
  return days * NS_PER_DAY + BigInt((t.hour * 60 + t.minute) * 60 + t.second) * 1_000_000_000n + BigInt(t.nanosecond);
}

/** The date and time a number of nanoseconds after 1970-01-01T00:00:00. */
export function fromEpochNanoseconds(ns: bigint): S7DateTime {
  let days = ns / NS_PER_DAY;
  let rest = ns % NS_PER_DAY;
  if (rest < 0n) {
    rest += NS_PER_DAY;
    days -= 1n;
  }
  const date = civilFromDays(Number(days) + EPOCH_DAYS);
  const seconds = Number(rest / 1_000_000_000n);
  return {
    ...date,
    hour: Math.floor(seconds / 3600),
    minute: Math.floor(seconds / 60) % 60,
    second: seconds % 60,
    nanosecond: Number(rest % 1_000_000_000n),
  };
}

/** A JavaScript Date read in UTC as an S7DateTime (millisecond precision). */
export function fromDate(date: Date): S7DateTime {
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
    nanosecond: date.getUTCMilliseconds() * 1_000_000,
  };
}

/** An S7DateTime as a JavaScript Date in UTC (sub-millisecond digits are dropped). */
export function toDate(t: S7DateTime): Date {
  const date = new Date(Date.UTC(2000, 0, 1, t.hour, t.minute, t.second, Math.floor(t.nanosecond / 1_000_000)));
  date.setUTCFullYear(t.year, t.month - 1, t.day);
  return date;
}

/** Compare two date-times: negative, zero or positive. */
export function compareDateTime(a: S7DateTime, b: S7DateTime): number {
  const ka = [a.year, a.month, a.day, a.hour, a.minute, a.second, a.nanosecond];
  const kb = [b.year, b.month, b.day, b.hour, b.minute, b.second, b.nanosecond];
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
  return 0;
}

/** A signed millisecond count as python-snap7's `get_time` writes it: `[-]D:H:M:S.mmm`. */
export function formatTime(ms: number): string {
  const sign = ms < 0 ? "-" : "";
  const value = Math.abs(ms);
  const seconds = Math.floor(value / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return `${sign}${Math.floor(hours / 24)}:${hours % 24}:${minutes % 60}:${seconds % 60}.${String(value % 1000).padStart(3, "0")}`;
}
