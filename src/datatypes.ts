/**
 * S7 areas, word lengths and item address encoding, ported from python-snap7's snap7/datatypes.py.
 */

/** Memory area codes on the wire. */
export enum S7Area {
  PE = 0x81,
  PA = 0x82,
  MK = 0x83,
  DB = 0x84,
  CT = 0x1c,
  TM = 0x1d,
}

/** Word lengths (transport sizes) of an item specification. */
export enum S7WordLen {
  BIT = 0x01,
  BYTE = 0x02,
  CHAR = 0x03,
  WORD = 0x04,
  INT = 0x05,
  DWORD = 0x06,
  DINT = 0x07,
  REAL = 0x08,
  COUNTER = 0x1c,
  TIMER = 0x1d,
  COUNTER_200 = 0x1e,
  TIMER_200 = 0x1f,
}

/** The largest value of the 24-bit address field. */
export const MAX_WIRE_ADDRESS = 0xffffff;

const ELEMENT_ADDRESSED = new Set<number>([
  S7WordLen.BIT,
  S7WordLen.TIMER,
  S7WordLen.COUNTER,
  S7WordLen.COUNTER_200,
  S7WordLen.TIMER_200,
]);

const WORD_LEN_SIZE = new Map<number, number>([
  [S7WordLen.BIT, 1],
  [S7WordLen.BYTE, 1],
  [S7WordLen.CHAR, 1],
  [S7WordLen.WORD, 2],
  [S7WordLen.INT, 2],
  [S7WordLen.DWORD, 4],
  [S7WordLen.DINT, 4],
  [S7WordLen.REAL, 4],
  [S7WordLen.COUNTER, 2],
  [S7WordLen.TIMER, 2],
  [S7WordLen.COUNTER_200, 2],
  [S7WordLen.TIMER_200, 2],
]);

/** Size in bytes of COUNT elements of a word length. */
export function getSizeBytes(wordLen: S7WordLen, count = 1): number {
  const size = WORD_LEN_SIZE.get(wordLen);
  if (size === undefined) throw new RangeError(`Unknown word length ${wordLen}`);
  return size * count;
}

/** Whether a start address counts elements (or bits) rather than bytes. */
export function isElementAddressed(wordLen: S7WordLen): boolean {
  return ELEMENT_ADDRESSED.has(wordLen);
}

/** Throw a RangeError when a range does not fit the 24-bit S7 address field. */
export function checkAddressRange(start: number, wordLen: S7WordLen, count: number): void {
  if (!Number.isInteger(start) || start < 0) throw new RangeError(`Start address must be non-negative, got ${start}`);
  let unit: string;
  let limit: number;
  let last: number;
  if (isElementAddressed(wordLen)) {
    unit = wordLen === S7WordLen.BIT ? "bit address" : "element number";
    limit = MAX_WIRE_ADDRESS;
    last = start + Math.max(count, 1) - 1;
  } else {
    unit = "byte address";
    limit = Math.floor(MAX_WIRE_ADDRESS / 8);
    last = start + Math.max(count, 1) * getSizeBytes(wordLen) - 1;
  }
  if (last > limit) {
    throw new RangeError(
      `Range at start ${start} ends at ${unit} ${last}, beyond the largest ${unit} ${limit} that fits the 24-bit S7 address field`,
    );
  }
}

function u16(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff)
    throw new RangeError(`${what} must fit in 16 bits, got ${value}`);
  return value;
}

/** The 12-byte item specification of a read or write. */
export function encodeAddress(
  area: S7Area,
  dbNumber: number,
  start: number,
  wordLen: S7WordLen,
  count: number,
): Buffer {
  checkAddressRange(start, wordLen, count);
  const address = isElementAddressed(wordLen) ? start : start * 8;
  const out = Buffer.alloc(12);
  out[0] = 0x12;
  out[1] = 0x0a;
  out[2] = 0x10;
  out[3] = wordLen;
  out.writeUInt16BE(u16(count, "count"), 4);
  out.writeUInt16BE(area === S7Area.DB ? u16(dbNumber, "DB number") : 0, 6);
  out[8] = area;
  out[9] = (address >>> 16) & 0xff;
  out[10] = (address >>> 8) & 0xff;
  out[11] = address & 0xff;
  return out;
}

/** Decode COUNT big-endian values of a word length. */
export function decodeS7Data(data: Uint8Array, wordLen: S7WordLen, count: number): Array<boolean | number> {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const size = getSizeBytes(wordLen);
  if (buf.length < size * count) throw new RangeError("Not enough data for the requested values");
  const values: Array<boolean | number> = [];
  for (let i = 0, offset = 0; i < count; i++, offset += size) {
    switch (wordLen) {
      case S7WordLen.BIT:
        values.push(buf[offset] !== 0);
        break;
      case S7WordLen.BYTE:
      case S7WordLen.CHAR:
        values.push(buf[offset]);
        break;
      case S7WordLen.WORD:
      case S7WordLen.COUNTER:
      case S7WordLen.TIMER:
      case S7WordLen.COUNTER_200:
      case S7WordLen.TIMER_200:
        values.push(buf.readUInt16BE(offset));
        break;
      case S7WordLen.INT:
        values.push(buf.readInt16BE(offset));
        break;
      case S7WordLen.DWORD:
        values.push(buf.readUInt32BE(offset));
        break;
      case S7WordLen.DINT:
        values.push(buf.readInt32BE(offset));
        break;
      case S7WordLen.REAL:
        values.push(buf.readFloatBE(offset));
        break;
    }
  }
  return values;
}

/** Encode values as big-endian data of a word length. */
export function encodeS7Data(values: ReadonlyArray<boolean | number>, wordLen: S7WordLen): Buffer {
  const size = getSizeBytes(wordLen);
  const out = Buffer.alloc(size * values.length);
  values.forEach((value, i) => {
    const offset = i * size;
    const n = typeof value === "boolean" ? (value ? 1 : 0) : value;
    switch (wordLen) {
      case S7WordLen.BIT:
        out[offset] = n ? 1 : 0;
        break;
      case S7WordLen.BYTE:
      case S7WordLen.CHAR:
        out[offset] = Math.trunc(n) & 0xff;
        break;
      case S7WordLen.WORD:
      case S7WordLen.COUNTER:
      case S7WordLen.TIMER:
      case S7WordLen.COUNTER_200:
      case S7WordLen.TIMER_200:
        out.writeUInt16BE(Math.trunc(n) & 0xffff, offset);
        break;
      case S7WordLen.INT:
        out.writeInt16BE(Math.trunc(n), offset);
        break;
      case S7WordLen.DWORD:
        out.writeUInt32BE(Number(BigInt.asUintN(32, BigInt(Math.trunc(n)))), offset);
        break;
      case S7WordLen.DINT:
        out.writeInt32BE(Math.trunc(n), offset);
        break;
      case S7WordLen.REAL:
        out.writeFloatBE(n, offset);
        break;
    }
  });
  return out;
}

function validateBitAddr(bit: number): void {
  if (!(bit >= 0 && bit <= 7)) throw new RangeError(`Bit address must be 0-7, got ${bit}`);
}

function parseIntStrict(text: string): number {
  const trimmed = text.trim();
  if (!/^[+-]?\d+(_\d+)*$/.test(trimmed)) throw new RangeError(`invalid literal for int(): '${text}'`);
  return Number.parseInt(trimmed.replace(/_/g, ""), 10);
}

/**
 * Parse an address like `DB1.DBX0.0`, `M10.5` or `IW20` to area, DB number and offset (bit offsets for bits).
 */
export function parseAddress(addressStr: string): [S7Area, number, number] {
  const address = addressStr.toUpperCase().trim();
  const bitOrByte = (rest: string, prefix2: string[], prefix1Len: number): number => {
    if (rest.includes(".")) {
      const parts = rest.slice(1).split(".");
      if (parts.length !== 2) throw new RangeError(`Unsupported address format: ${address}`);
      const bit = parseIntStrict(parts[1]);
      validateBitAddr(bit);
      return parseIntStrict(parts[0]) * 8 + bit;
    }
    if (prefix2.some((p) => rest.startsWith(p))) return parseIntStrict(rest.slice(2));
    return parseIntStrict(rest.slice(prefix1Len));
  };
  if (address.startsWith("DB")) {
    const dot = address.indexOf(".");
    if (dot < 0) throw new RangeError(`Invalid DB address format: ${address}`);
    const dbNumber = parseIntStrict(address.slice(2, dot));
    const addr = address.slice(dot + 1);
    let offset: number;
    if (addr.startsWith("DBX")) {
      if (addr.includes(".")) {
        const parts = addr.slice(3).split(".");
        if (parts.length !== 2) throw new RangeError(`Invalid DB address format: ${address}`);
        const bit = parseIntStrict(parts[1]);
        validateBitAddr(bit);
        offset = parseIntStrict(parts[0]) * 8 + bit;
      } else {
        offset = parseIntStrict(addr.slice(3)) * 8;
      }
    } else if (addr.startsWith("DBB") || addr.startsWith("DBW") || addr.startsWith("DBD")) {
      offset = parseIntStrict(addr.slice(3));
    } else {
      throw new RangeError(`Invalid DB address format: ${address}`);
    }
    return [S7Area.DB, dbNumber, offset];
  }
  if (address.startsWith("M")) return [S7Area.MK, 0, bitOrByte(address, ["MW", "MD"], 1)];
  if (address.startsWith("I")) return [S7Area.PE, 0, bitOrByte(address, ["IW", "ID"], 1)];
  if (address.startsWith("Q")) return [S7Area.PA, 0, bitOrByte(address, ["QW", "QD"], 1)];
  throw new RangeError(`Unsupported address format: ${address}`);
}
