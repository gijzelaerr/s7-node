/**
 * Read S7 values from a byte buffer, ported from python-snap7's snap7/util/getters.py.
 *
 * Every getter checks that the value fits in the buffer and throws {@link BufferTooShortError} when it
 * does not. Python's `str` and `timedelta` results become numbers here: TIME and TOD in milliseconds,
 * LTIME and LTOD in nanoseconds (bigint); DATE, DT, DTL and LDT become an {@link S7DateTime} (or a
 * date for DATE); 64-bit integers are bigints.
 */

import { decodeText, decodeUtf16be } from "./text.js";
import {
  type S7DateTime,
  checkDateTime,
  civilFromDays,
  compareDateTime,
  daysFromCivil,
  fromEpochNanoseconds,
} from "./values.js";

/** A value does not fit in the buffer at the given index. */
export class BufferTooShortError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "BufferTooShortError";
  }
}

function view(buffer: Uint8Array): Buffer {
  return Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/** Throw unless SIZE bytes at INDEX fit in the buffer. */
export function checkSpace(buffer: Uint8Array, byteIndex: number, size: number): void {
  if (!Number.isInteger(byteIndex) || byteIndex < 0) throw new RangeError(`invalid byte index ${byteIndex}`);
  if (byteIndex + size > buffer.length) {
    throw new BufferTooShortError(
      `${size} bytes at index ${byteIndex} do not fit in a buffer of ${buffer.length} bytes`,
    );
  }
}

/** Throw unless the bit index is 0..7. */
export function checkBitIndex(boolIndex: number): void {
  if (!(Number.isInteger(boolIndex) && boolIndex >= 0 && boolIndex <= 7))
    throw new RangeError(`Bit index must be 0-7, got ${boolIndex}`);
}

export function getBool(buffer: Uint8Array, byteIndex: number, boolIndex: number): boolean {
  checkSpace(buffer, byteIndex, 1);
  checkBitIndex(boolIndex);
  return (buffer[byteIndex] & (1 << boolIndex)) !== 0;
}

export function getByte(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 1);
  return buffer[byteIndex];
}

export function getWord(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 2);
  return view(buffer).readUInt16BE(byteIndex);
}

export function getInt(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 2);
  return view(buffer).readInt16BE(byteIndex);
}

export function getUint(buffer: Uint8Array, byteIndex: number): number {
  return getWord(buffer, byteIndex);
}

export function getReal(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 4);
  return view(buffer).readFloatBE(byteIndex);
}

/** A fixed-length string; trailing spaces are removed unless removePadding is false. */
export function getFstring(
  buffer: Uint8Array,
  byteIndex: number,
  maxLength: number,
  removePadding = true,
  encoding = "latin-1",
): string {
  checkSpace(buffer, byteIndex, maxLength);
  const text = decodeText(buffer.subarray(byteIndex, byteIndex + maxLength), encoding);
  return removePadding ? text.replace(/ +$/, "") : text;
}

/** An S7 STRING: maximum length, actual length, then the characters. */
export function getString(buffer: Uint8Array, byteIndex: number, encoding = "latin-1"): string {
  checkSpace(buffer, byteIndex, 2);
  const maxSize = buffer[byteIndex];
  const length = buffer[byteIndex + 1];
  if (length > maxSize || maxSize > 254) {
    throw new TypeError(
      `String contains ${length} chars, but max. ${maxSize} chars are expected or is larger than 254. Bytearray doesn't seem to be a valid string.`,
    );
  }
  if (byteIndex + 2 + length > buffer.length) {
    throw new BufferTooShortError(
      `String contains ${length} chars, but only ${buffer.length - byteIndex - 2} bytes are in the buffer`,
    );
  }
  return decodeText(buffer.subarray(byteIndex + 2, byteIndex + 2 + length), encoding);
}

export function getDword(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 4);
  return view(buffer).readUInt32BE(byteIndex);
}

export function getDint(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 4);
  return view(buffer).readInt32BE(byteIndex);
}

export function getUdint(buffer: Uint8Array, byteIndex: number): number {
  return getDword(buffer, byteIndex);
}

/** An S5TIME in milliseconds; throws when the count is not BCD. */
export function getS5time(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 2);
  const word = view(buffer).readUInt16BE(byteIndex);
  const base = [10, 100, 1000, 10000][(word >> 12) & 0x3];
  const digits = [(word >> 8) & 0xf, (word >> 4) & 0xf, word & 0xf];
  if (digits.some((d) => d > 9))
    throw new RangeError(`S5TIME count ${(word & 0xfff).toString(16).padStart(3, "0")} is not BCD`);
  return (digits[0] * 100 + digits[1] * 10 + digits[2]) * base;
}

/** A DATE_AND_TIME (BCD) as a date-time with millisecond precision. */
export function getDt(buffer: Uint8Array, byteIndex: number): S7DateTime {
  checkSpace(buffer, byteIndex, 8);
  const bcd = (b: number): number => (b >> 4) * 10 + (b & 0xf);
  const b = buffer.subarray(byteIndex, byteIndex + 8);
  let year = bcd(b[0]);
  year = year < 90 ? 2000 + year : 1900 + year;
  const ms = bcd(b[6]) * 10 + bcd(b[7] >> 4);
  const t: S7DateTime = {
    year,
    month: bcd(b[1]),
    day: bcd(b[2]),
    hour: bcd(b[3]),
    minute: bcd(b[4]),
    second: bcd(b[5]),
    nanosecond: ms * 1_000_000,
  };
  checkDateTime(t);
  return t;
}

/** A TIME as signed milliseconds. */
export function getTime(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 4);
  return view(buffer).readInt32BE(byteIndex);
}

export function getUsint(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 1);
  return buffer[byteIndex];
}

export function getSint(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 1);
  return view(buffer).readInt8(byteIndex);
}

export function getLint(buffer: Uint8Array, byteIndex: number): bigint {
  checkSpace(buffer, byteIndex, 8);
  return view(buffer).readBigInt64BE(byteIndex);
}

export function getLreal(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 8);
  return view(buffer).readDoubleBE(byteIndex);
}

export function getLword(buffer: Uint8Array, byteIndex: number): bigint {
  checkSpace(buffer, byteIndex, 8);
  return view(buffer).readBigUInt64BE(byteIndex);
}

export function getUlint(buffer: Uint8Array, byteIndex: number): bigint {
  return getLword(buffer, byteIndex);
}

/** A TIME_OF_DAY in milliseconds since midnight; throws for a day or more. */
export function getTod(buffer: Uint8Array, byteIndex: number): number {
  checkSpace(buffer, byteIndex, 4);
  const ms = view(buffer).readUInt32BE(byteIndex);
  if (ms >= 86_400_000)
    throw new RangeError("Time_Of_Date can't be extracted from bytearray. Bytearray contains unexpected values.");
  return ms;
}

/** A DATE (days since 1990-01-01) as year, month and day; throws after 2168-12-31. */
export function getDate(buffer: Uint8Array, byteIndex = 0): { year: number; month: number; day: number } {
  checkSpace(buffer, byteIndex, 2);
  const days = view(buffer).readUInt16BE(byteIndex);
  const date = civilFromDays(daysFromCivil(1990, 1, 1) + days);
  if (daysFromCivil(date.year, date.month, date.day) > daysFromCivil(2168, 12, 31))
    throw new RangeError("date_val is higher than specification allows.");
  return date;
}

/** An LTIME as signed nanoseconds. */
export function getLtime(buffer: Uint8Array, byteIndex: number): bigint {
  checkSpace(buffer, byteIndex, 8);
  return view(buffer).readBigInt64BE(byteIndex);
}

/** An LTIME_OF_DAY in nanoseconds since midnight; throws for a day or more. */
export function getLtod(buffer: Uint8Array, byteIndex: number): bigint {
  checkSpace(buffer, byteIndex, 8);
  const ns = view(buffer).readBigUInt64BE(byteIndex);
  if (ns / 1000n >= 86_400_000_000n) throw new RangeError("LTOD value exceeds 24 hours");
  return ns;
}

/** An LDT (nanoseconds since 1970-01-01) as a date-time. */
export function getLdt(buffer: Uint8Array, byteIndex: number): S7DateTime {
  checkSpace(buffer, byteIndex, 8);
  const t = fromEpochNanoseconds(view(buffer).readBigUInt64BE(byteIndex));
  checkDateTime(t);
  return t;
}

/** A DTL as a date-time; its weekday byte is not checked. */
export function getDtl(buffer: Uint8Array, byteIndex: number): S7DateTime {
  checkSpace(buffer, byteIndex, 12);
  const b = view(buffer);
  const t: S7DateTime = {
    year: b.readUInt16BE(byteIndex),
    month: b[byteIndex + 2],
    day: b[byteIndex + 3],
    hour: b[byteIndex + 5],
    minute: b[byteIndex + 6],
    second: b[byteIndex + 7],
    nanosecond: b.readUInt32BE(byteIndex + 8),
  };
  // Python's datetime keeps microseconds: compare and validate at that precision.
  const micro = { ...t, nanosecond: Math.floor(t.nanosecond / 1000) * 1000 };
  checkDateTime(micro);
  if (compareDateTime(micro, { year: 2554, month: 12, day: 31, hour: 23, minute: 59, second: 59, nanosecond: 0 }) > 0) {
    throw new RangeError("date_val is higher than specification allows.");
  }
  return t;
}

export function getChar(buffer: Uint8Array, byteIndex: number): string {
  checkSpace(buffer, byteIndex, 1);
  return String.fromCharCode(buffer[byteIndex]);
}

export function getWchar(buffer: Uint8Array, byteIndex: number): string {
  checkSpace(buffer, byteIndex, 2);
  if (buffer[byteIndex] === 0) return String.fromCharCode(buffer[byteIndex + 1]);
  return decodeUtf16be(buffer.subarray(byteIndex, byteIndex + 2));
}

/** An S7 WSTRING: maximum length, actual length (both in UTF-16 units), then the units. */
export function getWstring(buffer: Uint8Array, byteIndex: number): string {
  checkSpace(buffer, byteIndex, 4);
  const b = view(buffer);
  const maxChars = b.readUInt16BE(byteIndex);
  const chars = b.readUInt16BE(byteIndex + 2);
  if (chars > maxChars || maxChars > 16382) {
    throw new TypeError(
      `WString contains ${chars} chars, but max ${maxChars} chars are expected or is larger than 16382. Bytearray doesn't seem to be a valid string.`,
    );
  }
  const start = byteIndex + 4;
  if (start + chars * 2 > buffer.length) {
    throw new BufferTooShortError(
      `WString contains ${chars} chars, but only ${buffer.length - start} bytes are in the buffer`,
    );
  }
  return decodeUtf16be(buffer.subarray(start, start + chars * 2));
}
