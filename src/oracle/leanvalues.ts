/**
 * s7-lean's value model (LeanS7/DateTime.lean, LeanS7/TagValue.lean) for the `value`, `tagvalue` and
 * `tagencode` oracle kinds. Values are plain numbers as s7-lean keeps them (days, milliseconds,
 * nanoseconds, IEEE 754 bits); the ranges are TIA Portal's where it is stricter than python-snap7.
 * The library's getters and setters (src/util) keep python-snap7's behaviour.
 */

export type Scalar =
  | { k: "bool"; v: boolean }
  | { k: "nat"; v: bigint }
  | { k: "int"; v: bigint }
  | { k: "dt"; v: bigint[] }
  | { k: "dtl"; v: bigint[] }
  | { k: "chars"; v: number[] }
  | { k: "wchars"; v: number[] };

const hex2 = (n: number): string => n.toString(16).padStart(2, "0");

/** `Scalar.text`. */
export function scalarText(s: Scalar): string {
  switch (s.k) {
    case "bool":
      return s.v ? "1" : "0";
    case "nat":
    case "int":
      return s.v.toString();
    case "dt":
    case "dtl":
      return s.v.map(String).join(":");
    case "chars":
      return s.v.length === 0 ? "-" : s.v.map(hex2).join("");
    case "wchars":
      return s.v.length === 0 ? "-" : s.v.map((w) => hex2(w >> 8) + hex2(w & 0xff)).join("");
  }
}

export function beVal(bytes: ArrayLike<number>): bigint {
  let acc = 0n;
  for (let i = 0; i < bytes.length; i++) acc = acc * 256n + BigInt(bytes[i]);
  return acc;
}

export function beN(k: number, n: bigint): number[] {
  const out = new Array<number>(k);
  let v = n;
  for (let i = k - 1; i >= 0; i--) {
    out[i] = Number(((v % 256n) + 256n) % 256n);
    v /= 256n;
  }
  return out;
}

function decodeUnsigned(k: number, ok: (n: bigint) => boolean, b: number[]): bigint | undefined {
  if (b.length !== k) return undefined;
  const v = beVal(b);
  return ok(v) ? v : undefined;
}

function decodeSigned(k: number, b: number[]): bigint | undefined {
  if (b.length !== k) return undefined;
  const u = beVal(b);
  const m = 256n ** BigInt(k);
  return 2n * u < m ? u : u - m;
}

const unbcd = (b: number): number | undefined => (b >> 4 <= 9 && (b & 15) <= 9 ? (b >> 4) * 10 + (b & 15) : undefined);
const bcd = (n: number): number => (Math.floor(n / 10) * 16 + (n % 10)) & 0xff;

const isLeap = (y: number): boolean => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
function daysInMonth(y: number, m: number): number {
  if (m === 2) return isLeap(y) ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}
const validDate = (y: number, m: number, d: number): boolean => m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);

/** DT fields: year, month, day, hour, minute, second, millisecond, weekday. */
function dtValid(f: number[]): boolean {
  const [y, mo, d, h, mi, s, ms, wd] = f;
  return y >= 1990 && y <= 2089 && validDate(y, mo, d) && h < 24 && mi < 60 && s < 60 && ms < 1000 && wd < 16;
}

export function decodeDt(b: number[]): number[] | undefined {
  if (b.length !== 8) return undefined;
  const parts = b.slice(0, 7).map(unbcd);
  if (parts.some((p) => p === undefined)) return undefined;
  const [yy, mo, dd, hh, mi, ss, ms] = parts as number[];
  if (b[7] >> 4 > 9) return undefined;
  const v = [yy < 90 ? 2000 + yy : 1900 + yy, mo, dd, hh, mi, ss, ms * 10 + (b[7] >> 4), b[7] & 15];
  return dtValid(v) ? v : undefined;
}

function encodeDt(f: number[]): number[] {
  const [y, mo, d, h, mi, s, ms, wd] = f;
  return [
    bcd(y >= 2000 ? y - 2000 : y - 1900),
    bcd(mo),
    bcd(d),
    bcd(h),
    bcd(mi),
    bcd(s),
    bcd(Math.floor(ms / 10)),
    ((ms % 10) * 16 + wd) & 0xff,
  ];
}

const DTL_END = [4, 11, 23, 47, 16, 854775807];

/** DTL fields: year, month, day, weekday, hour, minute, second, nanosecond. */
function dtlValid(f: number[]): boolean {
  const [y, mo, d, wd, h, mi, s, ns] = f;
  if (!(y >= 1970 && y <= 2262 && validDate(y, mo, d) && wd >= 1 && wd <= 7 && h < 24 && mi < 60 && s < 60 && ns < 1e9))
    return false;
  if (y < 2262) return true;
  const key = [mo, d, h, mi, s, ns];
  for (let i = 0; i < key.length; i++) {
    if (key[i] !== DTL_END[i]) return key[i] < DTL_END[i];
  }
  return true;
}

export function decodeDtl(b: number[]): number[] | undefined {
  if (b.length !== 12) return undefined;
  const v = [b[0] * 256 + b[1], b[2], b[3], b[4], b[5], b[6], b[7], Number(beVal(b.slice(8)))];
  return dtlValid(v) ? v : undefined;
}

function encodeDtl(f: number[]): number[] {
  const [y, mo, d, wd, h, mi, s, ns] = f;
  return [...beN(2, BigInt(y)), mo, d, wd, h, mi, s, ...beN(4, BigInt(ns))];
}

const S5_BASE = [10, 100, 1000, 10000];

export function decodeS5Time(b: number[]): bigint | undefined {
  if (b.length !== 2) return undefined;
  const [hi, lo] = b;
  if ((hi & 15) > 9 || lo >> 4 > 9 || (lo & 15) > 9) return undefined;
  return BigInt(((hi & 15) * 100 + (lo >> 4) * 10 + (lo & 15)) * S5_BASE[(hi >> 4) % 4]);
}

function encodeS5Time(ms: bigint): number[] {
  const base = ms / 10n <= 999n ? 0 : ms / 100n <= 999n ? 1 : ms / 1000n <= 999n ? 2 : 3;
  const count = ms / BigInt(S5_BASE[base]);
  return [
    Number((BigInt(base * 16) + count / 100n) % 256n),
    Number((((count / 10n) % 10n) * 16n + (count % 10n)) % 256n),
  ];
}

export const DATE_MAX_DAYS = 65378n;
export const TOD_MAX_MS = 86399999n;
export const LTOD_MAX_NS = 86399999999999n;
export const LDT_MAX_NS = 9223372036854775807n;

const notSurrogate = (u: bigint | number): boolean => u < 0xd800 || u > 0xdfff;

/** The `value KIND HEX` kinds: the decoded number or fields, or undefined when refused. */
export function decodeValue(kind: string, b: number[]): string[] | undefined {
  const one = (v: bigint | undefined) => (v === undefined ? undefined : [v.toString()]);
  switch (kind) {
    case "date":
      return one(decodeUnsigned(2, (n) => n <= DATE_MAX_DAYS, b));
    case "tod":
      return one(decodeUnsigned(4, (n) => n <= TOD_MAX_MS, b));
    case "ltod":
      return one(decodeUnsigned(8, (n) => n <= LTOD_MAX_NS, b));
    case "ldt":
      return one(decodeUnsigned(8, (n) => n <= LDT_MAX_NS, b));
    case "char":
      return one(decodeUnsigned(1, () => true, b));
    case "wchar":
      return one(decodeUnsigned(2, notSurrogate, b));
    case "s5time":
      return one(decodeS5Time(b));
    case "time":
      return one(decodeSigned(4, b));
    case "ltime":
      return one(decodeSigned(8, b));
    case "dt":
      return decodeDt(b)?.map(String);
    case "dtl":
      return decodeDtl(b)?.map(String);
    default:
      return undefined;
  }
}

interface Codec {
  width: number;
  decode(b: number[]): Scalar | undefined;
  encode(s: Scalar): number[] | undefined;
}

function natCodec(k: number, ok: (n: bigint) => boolean = () => true): Codec {
  return {
    width: k,
    decode: (b) => {
      const v = decodeUnsigned(k, ok, b);
      return v === undefined ? undefined : { k: "nat", v };
    },
    encode: (s) => (s.k === "nat" && s.v < 256n ** BigInt(k) && ok(s.v) ? beN(k, s.v) : undefined),
  };
}

function intCodec(k: number): Codec {
  const m = 256n ** BigInt(k);
  return {
    width: k,
    decode: (b) => {
      const v = decodeSigned(k, b);
      return v === undefined ? undefined : { k: "int", v };
    },
    encode: (s) => (s.k === "int" && -m <= 2n * s.v && 2n * s.v < m ? beN(k, ((s.v % m) + m) % m) : undefined),
  };
}

const dtCodec: Codec = {
  width: 8,
  decode: (b) => {
    const v = decodeDt(b);
    return v === undefined ? undefined : { k: "dt", v: v.map(BigInt) };
  },
  encode: (s) => {
    if (s.k !== "dt" || s.v.length !== 8 || s.v.some((x) => x > 1n << 40n)) return undefined;
    const f = s.v.map(Number);
    return dtValid(f) ? encodeDt(f) : undefined;
  },
};

const dtlCodec: Codec = {
  width: 12,
  decode: (b) => {
    const v = decodeDtl(b);
    return v === undefined ? undefined : { k: "dtl", v: v.map(BigInt) };
  },
  encode: (s) => {
    if (s.k !== "dtl" || s.v.length !== 8 || s.v.some((x) => x > 1n << 40n)) return undefined;
    const f = s.v.map(Number);
    return dtlValid(f) ? encodeDtl(f) : undefined;
  },
};

const s5Codec: Codec = {
  width: 2,
  decode: (b) => {
    const v = decodeS5Time(b);
    return v === undefined ? undefined : { k: "nat", v };
  },
  encode: (s) => {
    if (s.k !== "nat") return undefined;
    const b = encodeS5Time(s.v);
    return decodeS5Time(b) === s.v ? b : undefined;
  },
};

function strCodec(n: number): Codec {
  return {
    width: 2 + n,
    decode: (b) => {
      if (b.length < 2) return undefined;
      const [m, l] = b;
      const rest = b.slice(2);
      if (rest.length === n && n <= 254 && l <= m && m <= 254 && l <= n) return { k: "chars", v: rest.slice(0, l) };
      return undefined;
    },
    encode: (s) => {
      if (s.k !== "chars" || !(s.v.length <= n && n <= 254)) return undefined;
      return [n, s.v.length, ...s.v, ...new Array<number>(n - s.v.length).fill(0x20)];
    },
  };
}

function fstrCodec(n: number): Codec {
  return {
    width: n,
    decode: (b) => {
      if (b.length !== n) return undefined;
      let end = b.length;
      while (end > 0 && b[end - 1] === 0x20) end--;
      return { k: "chars", v: b.slice(0, end) };
    },
    encode: (s) => {
      if (s.k !== "chars" || s.v.length > n || s.v[s.v.length - 1] === 0x20) return undefined;
      return [...s.v, ...new Array<number>(n - s.v.length).fill(0x20)];
    },
  };
}

export function units(b: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < b.length; i += 2) out.push(b[i] * 256 + b[i + 1]);
  return out;
}

function wstrCodec(n: number): Codec {
  return {
    width: 4 + 2 * n,
    decode: (b) => {
      if (b.length < 4) return undefined;
      const m = b[0] * 256 + b[1];
      const l = b[2] * 256 + b[3];
      const rest = b.slice(4);
      if (!(rest.length === 2 * n && n <= 16382 && l <= m && m <= 16382 && l <= n)) return undefined;
      const us = units(rest.slice(0, 2 * l));
      return us.every(notSurrogate) ? { k: "wchars", v: us } : undefined;
    },
    encode: (s) => {
      if (s.k !== "wchars" || !(s.v.length <= n && n <= 16382 && s.v.every((u) => u < 65536 && notSurrogate(u))))
        return undefined;
      return [
        ...beN(2, BigInt(n)),
        ...beN(2, BigInt(s.v.length)),
        ...s.v.flatMap((u) => [u >> 8, u & 0xff]),
        ...new Array<number>(2 * (n - s.v.length)).fill(0),
      ];
    },
  };
}

const CODECS: Record<string, Codec> = {
  BYTE: natCodec(1),
  SINT: intCodec(1),
  USINT: natCodec(1),
  CHAR: natCodec(1),
  INT: intCodec(2),
  UINT: natCodec(2),
  WORD: natCodec(2),
  WCHAR: natCodec(2, notSurrogate),
  DATE: natCodec(2, (n) => n <= DATE_MAX_DAYS),
  S5TIME: s5Codec,
  DINT: intCodec(4),
  UDINT: natCodec(4),
  DWORD: natCodec(4),
  REAL: natCodec(4),
  TIME: intCodec(4),
  TOD: natCodec(4, (n) => n <= TOD_MAX_MS),
  LINT: intCodec(8),
  ULINT: natCodec(8),
  LWORD: natCodec(8),
  LREAL: natCodec(8),
  LTIME: intCodec(8),
  LTOD: natCodec(8, (n) => n <= LTOD_MAX_NS),
  LDT: natCodec(8, (n) => n <= LDT_MAX_NS),
  DT: dtCodec,
  DTL: dtlCodec,
};

/** `textType`: STRING[n], WSTRING[n] or FSTRING[n] as kind and length. */
export function textType(datatype: string): [string, number] | undefined {
  const at = datatype.indexOf("[");
  if (at < 0) return undefined;
  const kind = datatype.slice(0, at);
  const rest = datatype.slice(at + 1);
  if (!["STRING", "WSTRING", "FSTRING"].includes(kind) || !rest.endsWith("]")) return undefined;
  const digits = rest.slice(0, -1);
  if (!/^[0-9]+$/.test(digits)) return undefined;
  const n = Number(digits);
  if (!Number.isSafeInteger(n)) return undefined;
  return [kind, n];
}

function layout(datatype: string): "bits" | Codec | undefined {
  if (datatype === "BOOL") return "bits";
  const text = textType(datatype);
  if (text !== undefined) {
    const [kind, n] = text;
    if (n > 1_000_000) return undefined;
    return kind === "FSTRING" ? fstrCodec(n) : kind === "STRING" ? strCodec(n) : wstrCodec(n);
  }
  return Object.hasOwn(CODECS, datatype) ? CODECS[datatype] : undefined;
}

const bitBytes = (bit: number, count: number): number => Math.floor((bit + count + 7) / 8);

function toBits(bytes: number[]): boolean[] {
  return bytes.flatMap((b) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ((b >> i) & 1) === 1));
}

function ofBits(bits: boolean[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) if (bits[i + j]) b |= 1 << j;
    out.push(b);
  }
  return out;
}

/** `decodeTag` for a DB tag of DATATYPE, COUNT and BIT. */
export function decodeTag(datatype: string, count: number, bit: number, bytes: number[]): Scalar[] | undefined {
  const l = layout(datatype);
  if (l === undefined) return undefined;
  if (l === "bits") {
    if (bytes.length !== bitBytes(bit, count)) return undefined;
    return toBits(bytes)
      .slice(bit, bit + count)
      .map((v) => ({ k: "bool", v }));
  }
  if (bytes.length !== l.width * count) return undefined;
  const out: Scalar[] = [];
  for (let i = 0; i < count; i++) {
    const v = l.decode(bytes.slice(i * l.width, (i + 1) * l.width));
    if (v === undefined) return undefined;
    out.push(v);
  }
  return out;
}

/** `encodeTag`: the bytes to write over CURRENT. */
export function encodeTag(
  datatype: string,
  count: number,
  bit: number,
  current: number[],
  values: Scalar[],
): number[] | undefined {
  const l = layout(datatype);
  if (l === undefined) return undefined;
  if (l === "bits") {
    if (current.length !== bitBytes(bit, count) || values.length !== count) return undefined;
    if (values.some((v) => v.k !== "bool")) return undefined;
    const bits = toBits(current);
    return ofBits([...bits.slice(0, bit), ...values.map((v) => v.v as boolean), ...bits.slice(bit + count)]);
  }
  if (values.length !== count) return undefined;
  const out: number[] = [];
  for (const v of values) {
    const b = l.encode(v);
    if (b === undefined) return undefined;
    out.push(...b);
  }
  return out;
}

const SIGNED = new Set(["SINT", "INT", "DINT", "LINT", "TIME", "LTIME"]);

const leanNat = (t: string): bigint | undefined => (/^[0-9]+$/.test(t) ? BigInt(t) : undefined);
const leanInt = (t: string): bigint | undefined => (/^-?[0-9]+$/.test(t) ? BigInt(t) : undefined);

/** `parseScalar` of DecodeMain.lean. */
export function parseScalar(datatype: string, text: string): Scalar | undefined {
  if (datatype === "BOOL")
    return text === "0" ? { k: "bool", v: false } : text === "1" ? { k: "bool", v: true } : undefined;
  const hex = (): number[] | undefined => {
    if (text === "-") return [];
    if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) return undefined;
    return Array.from(Buffer.from(text, "hex"));
  };
  if (datatype.startsWith("STRING[") || datatype.startsWith("FSTRING[")) {
    const b = hex();
    return b === undefined ? undefined : { k: "chars", v: b };
  }
  if (datatype.startsWith("WSTRING[")) {
    const b = hex();
    return b === undefined || b.length % 2 !== 0 ? undefined : { k: "wchars", v: units(b) };
  }
  if (SIGNED.has(datatype)) {
    const v = leanInt(text);
    return v === undefined ? undefined : { k: "int", v };
  }
  if (datatype === "DT" || datatype === "DTL") {
    const parts = text.split(":").map(leanNat);
    if (parts.length !== 8 || parts.some((p) => p === undefined)) return undefined;
    return { k: datatype === "DT" ? "dt" : "dtl", v: parts as bigint[] };
  }
  const v = leanNat(text);
  return v === undefined ? undefined : { k: "nat", v };
}
