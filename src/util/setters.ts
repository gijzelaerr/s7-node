/**
 * Write S7 values into a byte buffer, ported from python-snap7's snap7/util/setters.py.
 *
 * Integers out of their type's range are refused (as Python's struct.pack refuses them), never wrapped.
 * TIME and TOD take milliseconds, LTIME and LTOD nanoseconds (bigint); DT, DTL and LDT take an
 * {@link S7DateTime} (or a JavaScript Date, read in UTC).
 */

import { checkBitIndex, checkSpace } from "./getters.js";
import { encodeText, encodeUtf16be } from "./text.js";
import {
  type S7DateTime,
  checkDateTime,
  compareDateTime,
  daysFromCivil,
  fromDate,
  s7Weekday,
  toEpochNanoseconds,
} from "./values.js";

function view(buffer: Uint8Array): Buffer {
  return Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function int(value: number | bigint | boolean, min: number, max: number, what: string): number {
  const n =
    typeof value === "bigint" ? Number(value) : typeof value === "boolean" ? (value ? 1 : 0) : Math.trunc(value);
  if (!Number.isFinite(n) || n < min || n > max)
    throw new RangeError(`${what} requires ${min} <= number <= ${max}, got ${String(value)}`);
  return n;
}

function big(value: number | bigint, min: bigint, max: bigint, what: string): bigint {
  const n = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  if (n < min || n > max) throw new RangeError(`${what} requires ${min} <= number <= ${max}, got ${String(value)}`);
  return n;
}

function asDateTime(value: S7DateTime | Date): S7DateTime {
  return value instanceof Date ? fromDate(value) : value;
}

export function setBool(buffer: Uint8Array, byteIndex: number, boolIndex: number, value: boolean | number): Uint8Array {
  checkSpace(buffer, byteIndex, 1);
  checkBitIndex(boolIndex);
  if (value !== true && value !== false && value !== 0 && value !== 1)
    throw new TypeError(`Value value:${String(value)} is not a boolean expression.`);
  const mask = 1 << boolIndex;
  buffer[byteIndex] = value ? buffer[byteIndex] | mask : buffer[byteIndex] & ~mask;
  return buffer;
}

export function setByte(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  checkSpace(buffer, byteIndex, 1);
  buffer[byteIndex] = int(value, 0, 0xff, "byte format");
  return buffer;
}

export function setWord(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  checkSpace(buffer, byteIndex, 2);
  view(buffer).writeUInt16BE(int(value, 0, 0xffff, "'H' format"), byteIndex);
  return buffer;
}

export function setInt(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  checkSpace(buffer, byteIndex, 2);
  view(buffer).writeInt16BE(int(value, -0x8000, 0x7fff, "'h' format"), byteIndex);
  return buffer;
}

export function setUint(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  return setWord(buffer, byteIndex, value);
}

export function setReal(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  checkSpace(buffer, byteIndex, 4);
  view(buffer).writeFloatBE(Number(value), byteIndex);
  return buffer;
}

/** A fixed-length string padded with spaces. */
export function setFstring(
  buffer: Uint8Array,
  byteIndex: number,
  value: string,
  maxLength: number,
  encoding = "latin-1",
): Uint8Array {
  checkSpace(buffer, byteIndex, maxLength);
  const encoded = encodeText(value, encoding);
  if (encoded.length > maxLength)
    throw new RangeError(`encoded byte size ${encoded.length} > max_length ${maxLength} ${value}`);
  buffer.set(encoded, byteIndex);
  buffer.fill(0x20, byteIndex + encoded.length, byteIndex + maxLength);
  return buffer;
}

/** An S7 STRING of at most maxSize (<= 254) characters; the rest of the allocation is filled with spaces. */
export function setString(
  buffer: Uint8Array,
  byteIndex: number,
  value: string,
  maxSize = 254,
  encoding = "latin-1",
): Uint8Array {
  checkSpace(buffer, byteIndex, 2 + maxSize);
  if (typeof value !== "string") throw new TypeError(`Value value:${String(value)} is not from Type string`);
  if (maxSize > 254) throw new RangeError(`max_size: ${maxSize} > max. allowed 254 chars`);
  const encoded = encodeText(value, encoding);
  if (encoded.length > maxSize)
    throw new RangeError(`encoded byte size ${encoded.length} > max_size ${maxSize} ${value}`);
  buffer[byteIndex] = maxSize;
  buffer[byteIndex + 1] = encoded.length;
  buffer.set(encoded, byteIndex + 2);
  buffer.fill(0x20, byteIndex + 2 + encoded.length, byteIndex + 2 + maxSize);
  return buffer;
}

export function setDword(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  checkSpace(buffer, byteIndex, 4);
  view(buffer).writeUInt32BE(int(value, 0, 0xffffffff, "'I' format"), byteIndex);
  return buffer;
}

export function setDint(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  checkSpace(buffer, byteIndex, 4);
  view(buffer).writeInt32BE(int(value, -0x80000000, 0x7fffffff, "'i' format"), byteIndex);
  return buffer;
}

export function setUdint(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  return setDword(buffer, byteIndex, value);
}

/** An S5TIME from milliseconds (0 .. 9990000) or an `H:MM:SS[.ffffff]` text; the finest time base that fits is used. */
export function setS5time(buffer: Uint8Array, byteIndex: number, value: number | string): Uint8Array {
  checkSpace(buffer, byteIndex, 2);
  let ms: number;
  if (typeof value === "string") {
    const m = /^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?$/.exec(value.trim());
    if (m === null) throw new RangeError(`S5TIME string must look like 'H:MM:SS[.ffffff]', got '${value}'`);
    ms =
      ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 +
      Math.floor(Number((m[4] ?? "0").padEnd(6, "0")) / 1000);
  } else if (typeof value === "number" && Number.isFinite(value)) {
    ms = Math.floor(value);
  } else {
    throw new TypeError("S5TIME must be milliseconds or an 'H:MM:SS[.ffffff]' string");
  }
  if (ms < 0 || ms > 9_990_000) throw new RangeError("S5TIME must be between 0:00:00 and 2:46:30");
  let baseCode = 0;
  let count = 0;
  for (const [code, base] of [10, 100, 1000, 10000].entries()) {
    baseCode = code;
    count = Math.floor(ms / base);
    if (count <= 999) break;
  }
  const bcd = (Math.floor(count / 100) << 8) | ((Math.floor(count / 10) % 10) << 4) | (count % 10);
  view(buffer).writeUInt16BE((baseCode << 12) | bcd, byteIndex);
  return buffer;
}

/** A TIME from signed milliseconds, or from python-snap7's `[-]D:H:M:S.mmm` text. */
export function setTime(buffer: Uint8Array, byteIndex: number, value: number | string): Uint8Array {
  checkSpace(buffer, byteIndex, 4);
  let ms: number;
  if (typeof value === "string") {
    const m = /^(-?)(\d{1,2}):(2[0-3]|1?\d):([1-5]?\d):([1-5]?\d).(\d{1,3})$/.exec(value);
    if (m === null) throw new RangeError("time value out of range, please check the value interval");
    const sign = m[1] ? -1 : 1;
    ms =
      sign *
      ((((Number(m[2]) * 24 + Number(m[3])) * 60 + Number(m[4])) * 60 + Number(m[5])) * 1000 +
        Number(m[6].padEnd(3, "0")));
  } else {
    ms = Math.trunc(value);
  }
  if (!(ms >= -(2 ** 31) && ms < 2 ** 31))
    throw new RangeError("time value out of range, please check the value interval");
  view(buffer).writeInt32BE(ms, byteIndex);
  return buffer;
}

export function setUsint(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  checkSpace(buffer, byteIndex, 1);
  buffer[byteIndex] = int(value, 0, 0xff, "ubyte format");
  return buffer;
}

export function setSint(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  checkSpace(buffer, byteIndex, 1);
  view(buffer).writeInt8(int(value, -128, 127, "byte format"), byteIndex);
  return buffer;
}

export function setLreal(buffer: Uint8Array, byteIndex: number, value: number): Uint8Array {
  checkSpace(buffer, byteIndex, 8);
  view(buffer).writeDoubleBE(Number(value), byteIndex);
  return buffer;
}

export function setLword(buffer: Uint8Array, byteIndex: number, value: number | bigint): Uint8Array {
  checkSpace(buffer, byteIndex, 8);
  view(buffer).writeBigUInt64BE(big(value, 0n, 0xffffffffffffffffn, "'Q' format"), byteIndex);
  return buffer;
}

export function setChar(buffer: Uint8Array, byteIndex: number, value: string): Uint8Array {
  checkSpace(buffer, byteIndex, 1);
  if (typeof value !== "string") throw new TypeError(`Value value:${String(value)} is not from Type string`);
  const points = Array.from(value);
  if (points.length !== 1) throw new RangeError(`size chr_ : ${value} must be one character`);
  const code = points[0].codePointAt(0) ?? 0;
  if (code > 255)
    throw new RangeError(`chr_ : ${value} contains ascii value > 255, which is not compatible with PLC Type CHAR.`);
  buffer[byteIndex] = code;
  return buffer;
}

/** A DATE (1990-01-01 .. 2168-12-31) from year, month and day, or from a Date read in UTC. */
export function setDate(
  buffer: Uint8Array,
  byteIndex: number,
  value: { year: number; month: number; day: number } | Date,
): Uint8Array {
  checkSpace(buffer, byteIndex, 2);
  const d = value instanceof Date ? fromDate(value) : value;
  checkDateTime({ year: d.year, month: d.month, day: d.day, hour: 0, minute: 0, second: 0, nanosecond: 0 });
  const days = daysFromCivil(d.year, d.month, d.day) - daysFromCivil(1990, 1, 1);
  if (days < 0) throw new RangeError("date is lower than specification allows.");
  if (daysFromCivil(d.year, d.month, d.day) > daysFromCivil(2168, 12, 31))
    throw new RangeError("date is higher than specification allows.");
  view(buffer).writeUInt16BE(days, byteIndex);
  return buffer;
}

export function setWchar(buffer: Uint8Array, byteIndex: number, value: string): Uint8Array {
  checkSpace(buffer, byteIndex, 2);
  if (typeof value !== "string") throw new TypeError(`Value value:${String(value)} is not from Type string`);
  const points = Array.from(value);
  if (points.length !== 1) throw new RangeError(`Expected single character, got length ${points.length}`);
  const code = points[0].codePointAt(0) ?? 0;
  if (code > 0xffff)
    throw new RangeError(
      `Character U+${code.toString(16).toUpperCase()} is outside the Basic Multilingual Plane and does not fit in a wchar`,
    );
  buffer.set(encodeUtf16be(value), byteIndex);
  return buffer;
}

/** An S7 WSTRING of at most maxSize (<= 16382) characters, all in the Basic Multilingual Plane. */
export function setWstring(buffer: Uint8Array, byteIndex: number, value: string, maxSize = 16382): Uint8Array {
  if (typeof value !== "string") throw new TypeError(`Value value:${String(value)} is not from Type string`);
  if (maxSize > 16382) throw new RangeError(`max_size: ${maxSize} > max. allowed 16382 chars`);
  const points = Array.from(value);
  if (points.some((c) => (c.codePointAt(0) ?? 0) > 0xffff)) {
    throw new RangeError(
      "Value contains characters outside the Basic Multilingual Plane (codepoint > U+FFFF), which are not supported by the PLC WSTRING type.",
    );
  }
  if (points.length > maxSize) throw new RangeError(`size ${points.length} > max_size ${maxSize}`);
  const encoded = encodeUtf16be(value);
  checkSpace(buffer, byteIndex, 4 + encoded.length);
  const b = view(buffer);
  b.writeUInt16BE(maxSize, byteIndex);
  b.writeUInt16BE(points.length, byteIndex + 2);
  b.set(encoded, byteIndex + 4);
  return buffer;
}

/** A TIME_OF_DAY from milliseconds since midnight (0 .. 86399999). */
export function setTod(buffer: Uint8Array, byteIndex: number, ms: number): Uint8Array {
  checkSpace(buffer, byteIndex, 4);
  const value = Math.floor(ms);
  if (!(value >= 0 && value < 86_400_000))
    throw new RangeError("TIME_OF_DAY must be between 00:00:00.000 and 23:59:59.999");
  view(buffer).writeUInt32BE(value, byteIndex);
  return buffer;
}

/** A DTL with its weekday; nanoseconds are kept. */
export function setDtl(buffer: Uint8Array, byteIndex: number, value: S7DateTime | Date): Uint8Array {
  checkSpace(buffer, byteIndex, 12);
  const t = asDateTime(value);
  checkDateTime(t);
  if (compareDateTime(t, { year: 2554, month: 12, day: 31, hour: 23, minute: 59, second: 59, nanosecond: 0 }) > 0) {
    throw new RangeError("date_val is higher than specification allows.");
  }
  const b = view(buffer);
  b.writeUInt16BE(t.year, byteIndex);
  b[byteIndex + 2] = t.month;
  b[byteIndex + 3] = t.day;
  b[byteIndex + 4] = s7Weekday(t.year, t.month, t.day);
  b[byteIndex + 5] = t.hour;
  b[byteIndex + 6] = t.minute;
  b[byteIndex + 7] = t.second;
  b.writeUInt32BE(t.nanosecond, byteIndex + 8);
  return buffer;
}

/** A DATE_AND_TIME (BCD, years 1990..2089) with millisecond precision and weekday. */
export function setDt(buffer: Uint8Array, byteIndex: number, value: S7DateTime | Date): Uint8Array {
  checkSpace(buffer, byteIndex, 8);
  const t = asDateTime(value);
  checkDateTime(t);
  if (t.year < 1990 || t.year > 2089) throw new RangeError("DATE_AND_TIME year must be between 1990 and 2089");
  const bcd = (v: number): number => (Math.floor(v / 10) << 4) | (v % 10);
  const ms = Math.floor(t.nanosecond / 1_000_000);
  const b = buffer;
  b[byteIndex] = bcd(t.year % 100);
  b[byteIndex + 1] = bcd(t.month);
  b[byteIndex + 2] = bcd(t.day);
  b[byteIndex + 3] = bcd(t.hour);
  b[byteIndex + 4] = bcd(t.minute);
  b[byteIndex + 5] = bcd(t.second);
  b[byteIndex + 6] = bcd(Math.floor(ms / 10));
  b[byteIndex + 7] = ((ms % 10) << 4) | s7Weekday(t.year, t.month, t.day);
  return buffer;
}

export function setLint(buffer: Uint8Array, byteIndex: number, value: number | bigint): Uint8Array {
  checkSpace(buffer, byteIndex, 8);
  view(buffer).writeBigInt64BE(big(value, -(2n ** 63n), 2n ** 63n - 1n, "'q' format"), byteIndex);
  return buffer;
}

export function setUlint(buffer: Uint8Array, byteIndex: number, value: number | bigint): Uint8Array {
  return setLword(buffer, byteIndex, value);
}

/** An LTIME from signed nanoseconds. */
export function setLtime(buffer: Uint8Array, byteIndex: number, ns: number | bigint): Uint8Array {
  checkSpace(buffer, byteIndex, 8);
  view(buffer).writeBigInt64BE(big(ns, -(2n ** 63n), 2n ** 63n - 1n, "'q' format"), byteIndex);
  return buffer;
}

/** An LTIME_OF_DAY from nanoseconds since midnight (less than a day). */
export function setLtod(buffer: Uint8Array, byteIndex: number, ns: number | bigint): Uint8Array {
  checkSpace(buffer, byteIndex, 8);
  const n = big(ns, 0n, 2n ** 64n - 1n, "'Q' format");
  if (n >= 86_400_000_000_000n) throw new RangeError("LTOD value must be less than 24 hours");
  view(buffer).writeBigUInt64BE(n, byteIndex);
  return buffer;
}

/** An LDT (nanoseconds since 1970-01-01) from a date-time at or after the epoch. */
export function setLdt(buffer: Uint8Array, byteIndex: number, value: S7DateTime | Date): Uint8Array {
  checkSpace(buffer, byteIndex, 8);
  const t = asDateTime(value);
  checkDateTime(t);
  view(buffer).writeBigUInt64BE(big(toEpochNanoseconds(t), 0n, 2n ** 64n - 1n, "'Q' format"), byteIndex);
  return buffer;
}
