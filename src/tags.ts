/**
 * Tag addressing for S7 PLCs, ported from python-snap7's snap7/tags.py.
 *
 * Two dialects are supported:
 *
 * - **PLC4X / STEP 7**: `DB1.DBX0.0:BOOL`, `DB1:10:REAL`, `M10.5:BOOL`, `MW20:WORD`. The `:TYPE` suffix is required.
 * - **nodeS7 / pyS7**: `DB1,X0.0`, `DB1,R4`, `M10.5`, `IW22`. The comma separates DB from typecode.
 *
 * {@link parseTag} detects the dialect from its markers (`,` for nodeS7, `:TYPE` for PLC4X).
 */

import { Area } from "./types.js";
import * as getters from "./util/getters.js";
import * as setters from "./util/setters.js";
import type { S7DateTime } from "./util/values.js";

const TYPE_SIZE = new Map<string, number>([
  ["BOOL", 1],
  ["BYTE", 1],
  ["SINT", 1],
  ["USINT", 1],
  ["CHAR", 1],
  ["INT", 2],
  ["UINT", 2],
  ["WORD", 2],
  ["WCHAR", 2],
  ["DATE", 2],
  ["S5TIME", 2],
  ["DINT", 4],
  ["UDINT", 4],
  ["DWORD", 4],
  ["REAL", 4],
  ["TIME", 4],
  ["TOD", 4],
  ["LINT", 8],
  ["ULINT", 8],
  ["LWORD", 8],
  ["LREAL", 8],
  ["LTIME", 8],
  ["LTOD", 8],
  ["LDT", 8],
  ["DT", 8],
  ["DTL", 12],
]);

/** `STRING[n]`, `WSTRING[n]`, `FSTRING[n]` (Python's re.match with `$`: a final newline is allowed). */
const STRING_RE = /^(STRING|WSTRING|FSTRING)\[(\d+)\]\n?$/i;

/** Python's str.upper() for the characters tag addresses use; other characters are mapped too. */
function upper(text: string): string {
  return text.toUpperCase();
}

/** Python's str.strip() whitespace. */
const PY_SPACE = "\\s\\x1c-\\x1f\\x85";
function strip(text: string): string {
  return text.replace(new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "gu"), "");
}

function stringMatch(datatype: string): [string, string] | undefined {
  const m = STRING_RE.exec(upper(datatype));
  return m === null ? undefined : [m[1], m[2]];
}

const AREA_PREFIX = new Map<Area, string>([
  [Area.DB, "DB"],
  [Area.MK, "M"],
  [Area.PE, "I"],
  [Area.PA, "Q"],
]);

/** Fields of a tag. */
export interface TagFields {
  area: Area;
  dbNumber: number;
  byteOffset: number;
  datatype: string;
  bit?: number;
  count?: number;
  name?: string;
  accessSequence?: number[];
  symbolCrc?: number;
}

/** A typed reference to a value in a PLC data area. */
export class Tag {
  area: Area;
  dbNumber: number;
  byteOffset: number;
  datatype: string;
  bit: number;
  count: number;
  name: string;
  /** LID path for symbolic access to optimized DBs (S7CommPlus only). */
  accessSequence: number[];
  symbolCrc: number;

  constructor(fields: TagFields) {
    this.area = fields.area;
    this.dbNumber = fields.dbNumber;
    this.byteOffset = fields.byteOffset;
    this.datatype = fields.datatype;
    this.bit = fields.bit ?? 0;
    this.count = fields.count ?? 1;
    this.name = fields.name ?? "";
    this.accessSequence = fields.accessSequence ?? [];
    this.symbolCrc = fields.symbolCrc ?? 0;
    if (upper(this.datatype) === "BOOL" && !(this.bit >= 0 && this.bit <= 7))
      throw new RangeError(`Bit index must be 0-7, got ${this.bit}`);
  }

  get isSymbolic(): boolean {
    return this.accessSequence.length > 0;
  }

  /** Total size in bytes, array included. A BOOL array is packed bit by bit from the tag's bit. */
  get size(): number {
    const up = upper(this.datatype);
    const s = stringMatch(this.datatype);
    let elem: number;
    if (s !== undefined) {
      const length = Number.parseInt(s[1], 10);
      elem = s[0] === "FSTRING" ? length : s[0] === "STRING" ? 2 + length : 4 + length * 2;
    } else if (TYPE_SIZE.has(up)) {
      elem = TYPE_SIZE.get(up)!;
    } else {
      throw new RangeError(`Unknown S7 type: ${this.datatype}`);
    }
    if (up === "BOOL") return Math.floor((this.bit + this.count + 7) / 8);
    return elem * this.count;
  }

  toString(): string {
    return renderPlc4x(this);
  }

  /** Parse a PLC4X address (same as {@link PLC4XTag.parse}). */
  static fromString(address: string, name = ""): PLC4XTag {
    return PLC4XTag.parse(address, name);
  }

  /** A tag for symbolic access from an LID access string such as `8A0E0001.A`. */
  static fromAccessString(
    accessString: string,
    datatype: string,
    options: { name?: string; symbolCrc?: number; count?: number } = {},
  ): Tag {
    const parts = strip(accessString).split(".");
    const ids = parts.map((p) => {
      if (!/^[0-9a-fA-F]+$/.test(p)) throw new RangeError(`Invalid access string: ${accessString}`);
      return Number.parseInt(p, 16);
    });
    const accessArea = ids[0];
    let area = Area.DB;
    let db = 0;
    if (accessArea >= 0x8a0e0000) db = accessArea - 0x8a0e0000;
    else if (accessArea === 82) area = Area.MK;
    else if (accessArea === 80) area = Area.PE;
    else if (accessArea === 81) area = Area.PA;
    const [resolved, parsedCount] = parseType(datatype);
    return new Tag({
      area,
      dbNumber: db,
      byteOffset: 0,
      datatype: resolved,
      count: parsedCount > 1 ? parsedCount : (options.count ?? 1),
      name: options.name ?? "",
      accessSequence: ids.slice(1),
      symbolCrc: options.symbolCrc ?? 0,
    });
  }
}

/** A tag parsed from PLC4X syntax; renders back to PLC4X. */
export class PLC4XTag extends Tag {
  static parse(address: string, name = ""): PLC4XTag {
    const s = upper(strip(address));
    if (!s.includes(":"))
      throw new RangeError(`PLC4X tag address must include type (e.g. 'DB1.DBX0.0:BOOL'): ${address}`);
    const parts = s.split(":");
    if (parts.length === 3 && parts[0].startsWith("DB")) {
      const [dbPart, offsetPart, typePart] = parts;
      const db = parseNumber(dbPart.slice(2), address);
      const [byteOffset, bit] = parseOffset(offsetPart, address);
      const [datatype, count] = parseType(typePart, address);
      checkBit(datatype, offsetPart, address);
      return new PLC4XTag({ area: Area.DB, dbNumber: db, byteOffset, bit, datatype, count, name });
    }
    if (parts.length !== 2) throw new RangeError(`Invalid PLC4X tag address: ${address}`);
    let [addr] = parts;
    const [datatype, count] = parseType(parts[1], address);
    if (addr.startsWith("%")) addr = addr.slice(1);
    if (addr.startsWith("DB") && addr.includes(".")) {
      const dot = addr.indexOf(".");
      const db = parseNumber(addr.slice(2, dot), address);
      const rest = addr.slice(dot + 1);
      const [byteOffset, bit] = parseDbAddress(rest, address);
      checkBit(datatype, rest, address);
      return new PLC4XTag({ area: Area.DB, dbNumber: db, byteOffset, bit, datatype, count, name });
    }
    for (const [prefix, area] of [
      ["M", Area.MK],
      ["I", Area.PE],
      ["Q", Area.PA],
    ] as const) {
      if (addr.startsWith(prefix)) {
        const [byteOffset, bit] = parseSimpleAddress(addr.slice(1), address);
        checkBit(datatype, addr, address);
        return new PLC4XTag({ area, dbNumber: 0, byteOffset, bit, datatype, count, name });
      }
    }
    throw new RangeError(`Unsupported PLC4X tag address: ${address}`);
  }

  override toString(): string {
    return renderPlc4x(this);
  }
}

const NODES7_DB_RE = /^DB([0-9]+),([A-Z]+)([0-9]+)(?:\.([0-9]+))?$/;
const NODES7_AREA_RE = /^([MIQEA])([A-Z]*)([0-9]+)(?:\.([0-9]+))?$/;

const NODES7_TYPECODES: Array<[string, string]> = [
  ["USINT", "USINT"],
  ["SINT", "SINT"],
  ["ULI", "ULINT"],
  ["LI", "LINT"],
  ["LW", "LWORD"],
  ["LR", "LREAL"],
  ["WS", "WSTRING"],
  ["DI", "DINT"],
  ["DW", "DWORD"],
  ["X", "BOOL"],
  ["B", "BYTE"],
  ["C", "CHAR"],
  ["I", "INT"],
  ["W", "WORD"],
  ["D", "DWORD"],
  ["R", "REAL"],
  ["S", "STRING"],
];

const NODES7_AREA_MAP: Record<string, Area> = { M: Area.MK, I: Area.PE, Q: Area.PA, E: Area.PE, A: Area.PA };

const TYPE_TO_NODES7_CODE = new Map<string, string>([
  ["BOOL", "X"],
  ["BYTE", "B"],
  ["CHAR", "C"],
  ["SINT", "SINT"],
  ["USINT", "USINT"],
  ["INT", "I"],
  ["WORD", "W"],
  ["DINT", "DI"],
  ["DWORD", "DW"],
  ["REAL", "R"],
  ["LREAL", "LR"],
  ["LINT", "LI"],
  ["ULINT", "ULI"],
  ["LWORD", "LW"],
]);

/** Python's int() of an ASCII digit string (the regexes only let ASCII digits through). */
function digits(text: string): number {
  return Number.parseInt(text, 10);
}

function nodes7Type(typecode: string, trailing: string | undefined): [string, number, number] {
  for (const [prefix, dtype] of NODES7_TYPECODES) {
    if (typecode !== prefix) continue;
    if (dtype === "BOOL") {
      if (trailing === undefined) throw new RangeError("nodeS7 BOOL address needs a bit suffix (X0.0)");
      return ["BOOL", digits(trailing), 1];
    }
    if (dtype === "STRING" || dtype === "WSTRING") {
      if (trailing === undefined) throw new RangeError(`nodeS7 ${dtype} address needs a length suffix (S0.20)`);
      return [`${dtype}[${digits(trailing)}]`, 0, 1];
    }
    if (trailing !== undefined) throw new RangeError(`nodeS7 ${dtype} address does not take a trailing .N suffix`);
    return [dtype, 0, 1];
  }
  throw new RangeError(`Unknown nodeS7 typecode: '${typecode}'`);
}

/** A tag parsed from nodeS7 syntax; renders back to nodeS7 when nodeS7 can name it. */
export class NodeS7Tag extends Tag {
  static parse(address: string, name = ""): NodeS7Tag {
    let s = upper(strip(address));
    if (s.startsWith("%")) s = s.slice(1);
    if (s.startsWith("DB") && s.includes(",")) {
      const m = NODES7_DB_RE.exec(s);
      if (m === null) throw new RangeError(`Invalid nodeS7 DB address: ${address}`);
      const [datatype, bit, count] = nodes7Type(m[2], m[4]);
      return new NodeS7Tag({
        area: Area.DB,
        dbNumber: digits(m[1]),
        byteOffset: digits(m[3]),
        bit,
        datatype,
        count,
        name,
      });
    }
    const m = NODES7_AREA_RE.exec(s);
    if (m !== null) {
      const area = NODES7_AREA_MAP[m[1]];
      const typecode = m[2];
      const offset = digits(m[3]);
      const trailing = m[4];
      if (typecode === "") {
        if (trailing === undefined) {
          throw new RangeError(
            `Ambiguous nodeS7 address '${address}': bare area+offset needs a bit suffix (M7.1) or typecode (MW7).`,
          );
        }
        return new NodeS7Tag({
          area,
          dbNumber: 0,
          byteOffset: offset,
          bit: digits(trailing),
          datatype: "BOOL",
          count: 1,
          name,
        });
      }
      const [datatype, bit, count] = nodes7Type(typecode, trailing);
      return new NodeS7Tag({ area, dbNumber: 0, byteOffset: offset, bit, datatype, count, name });
    }
    throw new RangeError(`Invalid nodeS7 tag address: ${address}`);
  }

  override toString(): string {
    return nodes7NameError(this) !== undefined ? renderPlc4x(this) : renderNodes7(this);
  }
}

/**
 * Parse a tag address in either dialect. A `,` selects nodeS7, a `:` PLC4X. With strict (the default) one
 * of the markers is required and the type must have a known size; without it bare forms such as `M7.1`
 * or `IW22` go to the nodeS7 parser.
 */
export function parseTag(address: string, options: { strict?: boolean; name?: string } = {}): Tag {
  const strict = options.strict ?? true;
  const name = options.name ?? "";
  const s = strip(address);
  let tag: Tag;
  if (s.includes(",")) tag = NodeS7Tag.parse(s, name);
  else if (s.includes(":")) tag = PLC4XTag.parse(s, name);
  else if (strict) {
    throw new RangeError(
      `Ambiguous tag syntax '${address}': must contain ',' (nodeS7) or ':TYPE' (PLC4X). Pass strict=false to accept bare short forms.`,
    );
  } else tag = NodeS7Tag.parse(s, name);
  if (strict) {
    try {
      void tag.size;
    } catch {
      throw new RangeError(`Tag address '${address}' has a type with no known size: ${tag.datatype}`);
    }
  }
  return tag;
}

/** A tag value as {@link decodeTag} returns it. */
export type ScalarValue =
  boolean | number | bigint | string | S7DateTime | { year: number; month: number; day: number };
export type TagValue = ScalarValue | ScalarValue[];

/** Decode a tag's bytes (from offset 0) into its value, or an array of values when count > 1. */
export function decodeTag(tag: Tag, data: Uint8Array, encoding = "latin-1"): TagValue {
  const up = upper(tag.datatype);
  const s = stringMatch(tag.datatype);
  if (s !== undefined) {
    const length = Number.parseInt(s[1], 10);
    if (s[0] === "FSTRING") return getters.getFstring(data, 0, length, true, encoding);
    if (s[0] === "STRING") return getters.getString(data, 0, encoding);
    return getters.getWstring(data, 0);
  }
  if (up === "BOOL" && tag.count > 1) {
    const out: boolean[] = [];
    for (let i = 0; i < tag.count; i++)
      out.push(getters.getBool(data, Math.floor((tag.bit + i) / 8), (tag.bit + i) % 8));
    return out;
  }
  if (tag.count > 1) {
    const per = tag.size / tag.count;
    const out: ScalarValue[] = [];
    for (let i = 0; i < tag.count; i++) out.push(decodeScalar(up, data.subarray(i * per, (i + 1) * per), tag.bit));
    return out;
  }
  return decodeScalar(up, data, tag.bit);
}

function decodeScalar(datatype: string, data: Uint8Array, bit: number): ScalarValue {
  switch (datatype) {
    case "BOOL":
      return getters.getBool(data, 0, bit);
    case "BYTE":
      return getters.getByte(data, 0);
    case "SINT":
      return getters.getSint(data, 0);
    case "USINT":
      return getters.getUsint(data, 0);
    case "CHAR":
      return getters.getChar(data, 0);
    case "INT":
      return getters.getInt(data, 0);
    case "UINT":
      return getters.getUint(data, 0);
    case "WORD":
      return getters.getWord(data, 0);
    case "WCHAR":
      return getters.getWchar(data, 0);
    case "DATE":
      return getters.getDate(data, 0);
    case "S5TIME":
      return getters.getS5time(data, 0);
    case "DINT":
      return getters.getDint(data, 0);
    case "UDINT":
      return getters.getUdint(data, 0);
    case "DWORD":
      return getters.getDword(data, 0);
    case "REAL":
      return getters.getReal(data, 0);
    case "TIME":
      return getters.getTime(data, 0);
    case "TOD":
      return getters.getTod(data, 0);
    case "LINT":
      return getters.getLint(data, 0);
    case "ULINT":
      return getters.getUlint(data, 0);
    case "LWORD":
      return getters.getLword(data, 0);
    case "LREAL":
      return getters.getLreal(data, 0);
    case "LTIME":
      return getters.getLtime(data, 0);
    case "LTOD":
      return getters.getLtod(data, 0);
    case "LDT":
      return getters.getLdt(data, 0);
    case "DT":
      return getters.getDt(data, 0);
    case "DTL":
      return getters.getDtl(data, 0);
  }
  throw new RangeError(`Unsupported tag datatype: ${datatype}`);
}

/**
 * Encode a value (or an array of count values) into a tag's buffer of at least tag.size bytes. For BOOL the
 * buffer must hold the bytes' current values, since the other bits are kept.
 */
export function encodeTag(tag: Tag, buf: Uint8Array, value: TagValue, encoding = "latin-1"): void {
  const up = upper(tag.datatype);
  const s = stringMatch(tag.datatype);
  if (s !== undefined) {
    const length = Number.parseInt(s[1], 10);
    if (typeof value !== "string") throw new TypeError(`Value value:${String(value)} is not from Type string`);
    if (s[0] === "FSTRING") setters.setFstring(buf, 0, value, length, encoding);
    else if (s[0] === "STRING") setters.setString(buf, 0, value, length, encoding);
    else setters.setWstring(buf, 0, value, length);
    return;
  }
  if (up === "BOOL" && tag.count > 1) {
    const values = Array.isArray(value) ? value : [value];
    if (values.length !== tag.count) throw new RangeError(`expected ${tag.count} BOOL values, got ${values.length}`);
    values.forEach((v, i) => setters.setBool(buf, Math.floor((tag.bit + i) / 8), (tag.bit + i) % 8, v as boolean));
    return;
  }
  if (tag.count > 1) {
    if (!Array.isArray(value)) throw new TypeError("an array tag needs an array of values");
    const per = tag.size / tag.count;
    value.forEach((v, i) => encodeScalar(up, buf, i * per, v, tag.bit));
    return;
  }
  encodeScalar(up, buf, 0, value as ScalarValue, tag.bit);
}

function encodeScalar(datatype: string, buf: Uint8Array, offset: number, value: ScalarValue, bit: number): void {
  const n = value as number;
  switch (datatype) {
    case "BOOL":
      setters.setBool(buf, offset, bit, value as boolean);
      return;
    case "BYTE":
      setters.setByte(buf, offset, n);
      return;
    case "USINT":
      setters.setUsint(buf, offset, n);
      return;
    case "SINT":
      setters.setSint(buf, offset, n);
      return;
    case "CHAR":
      setters.setChar(buf, offset, value as string);
      return;
    case "INT":
      setters.setInt(buf, offset, n);
      return;
    case "UINT":
      setters.setUint(buf, offset, n);
      return;
    case "WORD":
      setters.setWord(buf, offset, n);
      return;
    case "WCHAR":
      setters.setWchar(buf, offset, value as string);
      return;
    case "DATE":
      setters.setDate(buf, offset, value as { year: number; month: number; day: number });
      return;
    case "S5TIME":
      setters.setS5time(buf, offset, value as number | string);
      return;
    case "DINT":
      setters.setDint(buf, offset, n);
      return;
    case "UDINT":
      setters.setUdint(buf, offset, n);
      return;
    case "DWORD":
      setters.setDword(buf, offset, n);
      return;
    case "REAL":
      setters.setReal(buf, offset, n);
      return;
    case "TIME":
      setters.setTime(buf, offset, value as number | string);
      return;
    case "TOD":
      setters.setTod(buf, offset, n);
      return;
    case "LINT":
      setters.setLint(buf, offset, value as number | bigint);
      return;
    case "ULINT":
      setters.setUlint(buf, offset, value as number | bigint);
      return;
    case "LWORD":
      setters.setLword(buf, offset, value as number | bigint);
      return;
    case "LREAL":
      setters.setLreal(buf, offset, n);
      return;
    case "LTIME":
      setters.setLtime(buf, offset, value as number | bigint);
      return;
    case "LTOD":
      setters.setLtod(buf, offset, value as number | bigint);
      return;
    case "LDT":
      setters.setLdt(buf, offset, value as S7DateTime);
      return;
    case "DT":
      setters.setDt(buf, offset, value as S7DateTime);
      return;
    case "DTL":
      setters.setDtl(buf, offset, value as S7DateTime);
      return;
  }
  throw new RangeError(`Unsupported tag datatype: ${datatype}`);
}

/** A tag in PLC4X syntax. */
export function renderPlc4x(tag: Tag): string {
  const up = upper(tag.datatype);
  let dtPart: string;
  if (stringMatch(tag.datatype) !== undefined) dtPart = tag.datatype;
  else if (tag.count > 1) dtPart = `${tag.datatype}[${tag.count}]`;
  else dtPart = tag.datatype;
  if (tag.area === Area.DB) {
    if (up === "BOOL") return `DB${tag.dbNumber}.DBX${tag.byteOffset}.${tag.bit}:${upper(dtPart)}`;
    return `DB${tag.dbNumber}:${tag.byteOffset}:${dtPart}`;
  }
  const prefix = AREA_PREFIX.get(tag.area) ?? "?";
  if (up === "BOOL") return `${prefix}${tag.byteOffset}.${tag.bit}:${upper(dtPart)}`;
  return `${prefix}${tag.byteOffset}:${dtPart}`;
}

/** Why nodeS7 syntax cannot name a tag, or undefined when its nodeS7 text reads back as the same tag. */
export function nodes7NameError(tag: Tag): string | undefined {
  const up = upper(tag.datatype);
  const s = stringMatch(tag.datatype);
  if (!AREA_PREFIX.has(tag.area)) return `area ${tag.area}`;
  if (tag.area !== Area.DB && tag.dbNumber !== 0) return `DB number ${tag.dbNumber} outside a DB`;
  if (tag.accessSequence.length > 0) return "symbolic access";
  if (tag.count !== 1) return `array of ${tag.count}`;
  if (up === "BOOL") return undefined;
  if (tag.bit !== 0) return `bit ${tag.bit} of a ${tag.datatype}`;
  if (s !== undefined) {
    if (s[0] === "FSTRING") return "FSTRING";
    if (String(Number.parseInt(s[1], 10)) !== s[1]) return `string length written '${s[1]}'`;
    return undefined;
  }
  if (!TYPE_TO_NODES7_CODE.has(up)) return `type ${tag.datatype} has no nodeS7 typecode`;
  return undefined;
}

/** A tag in nodeS7 syntax; throws when nodeS7 cannot name it (arrays, FSTRING, types without a typecode). */
export function renderNodes7(tag: Tag): string {
  const error = nodes7NameError(tag);
  if (error !== undefined)
    throw new RangeError(`nodeS7 syntax cannot name this tag (${error}); use PLC4X syntax: ${renderPlc4x(tag)}`);
  const up = upper(tag.datatype);
  const s = stringMatch(tag.datatype);
  const prefix = AREA_PREFIX.get(tag.area)!;
  if (tag.area === Area.DB) {
    if (up === "BOOL") return `DB${tag.dbNumber},X${tag.byteOffset}.${tag.bit}`;
    if (s !== undefined) return `DB${tag.dbNumber},${s[0] === "STRING" ? "S" : "WS"}${tag.byteOffset}.${s[1]}`;
    return `DB${tag.dbNumber},${TYPE_TO_NODES7_CODE.get(up)}${tag.byteOffset}`;
  }
  if (up === "BOOL") return `${prefix}${tag.byteOffset}.${tag.bit}`;
  if (s !== undefined) return `${prefix}${s[0] === "STRING" ? "S" : "WS"}${tag.byteOffset}.${s[1]}`;
  return `${prefix}${TYPE_TO_NODES7_CODE.get(up)}${tag.byteOffset}`;
}

/** A DB number, offset, bit, length or count: ASCII digits only. */
function parseNumber(s: string, address = ""): number {
  if (s.length === 0 || !/^[0-9]+$/.test(s))
    throw new RangeError(`Invalid number '${s}' in tag address '${address || s}'`);
  return Number.parseInt(s, 10);
}

/** `INT` or `INT[5]` as datatype and count. */
function parseType(typePart: string, address = ""): [string, number] {
  const t = strip(typePart);
  if (t.includes("[") && t.endsWith("]")) {
    const open = t.indexOf("[");
    const base = t.slice(0, open);
    const inner = t.slice(open + 1, -1);
    if (["STRING", "WSTRING", "FSTRING"].includes(upper(base))) {
      parseNumber(inner, address || t);
      return [t, 1];
    }
    const count = parseNumber(inner, address || t);
    if (count < 1) throw new RangeError(`Array count must be at least 1 in '${address || t}'`);
    return [base, count];
  }
  return [t, 1];
}

function parseOffset(s: string, address = ""): [number, number] {
  if (s.includes(".")) {
    const parts = s.split(".");
    if (parts.length !== 2) throw new RangeError(`too many values to unpack in '${address}'`);
    return [parseNumber(parts[0], address), parseNumber(parts[1], address)];
  }
  return [parseNumber(s, address), 0];
}

function checkBit(datatype: string, addrPart: string, address: string): void {
  if (addrPart.includes(".") && upper(datatype) !== "BOOL")
    throw new RangeError(`Only a BOOL tag takes a bit index: ${address}`);
}

function parseDbAddress(s: string, address = ""): [number, number] {
  if (s.startsWith("DBX")) return parseOffset(s.slice(3), address);
  if (s.startsWith("DBB") || s.startsWith("DBW") || s.startsWith("DBD")) return [parseNumber(s.slice(3), address), 0];
  throw new RangeError(`Invalid DB address: ${s}`);
}

function parseSimpleAddress(s: string, address = ""): [number, number] {
  if (s.startsWith("B") || s.startsWith("W") || s.startsWith("D")) return [parseNumber(s.slice(1), address), 0];
  return parseOffset(s, address);
}

function makeTag(name: string, db: number, offset: string, datatype: string, bit = 0): Tag {
  const [byteOffset, parsedBit] = parseOffset(strip(String(offset)));
  return new Tag({ area: Area.DB, dbNumber: db, byteOffset, bit: bit || parsedBit, datatype, name });
}

/** Tags from CSV text with the columns `tag`, `db`, `offset`, `type` and optionally `bit`. */
export function loadCsv(text: string): Map<string, Tag> {
  const rows = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const tags = new Map<string, Tag>();
  if (rows.length === 0) return tags;
  const header = splitCsvLine(rows[0]).map((h) => h.trim());
  for (const line of rows.slice(1)) {
    const cells = splitCsvLine(line);
    const row = new Map(header.map((h, i) => [h, cells[i] ?? ""]));
    const name = (row.get("tag") ?? "").trim();
    const bitText = (row.get("bit") ?? "").trim();
    tags.set(
      name,
      makeTag(
        name,
        Number.parseInt(row.get("db") ?? "", 10),
        row.get("offset") ?? "",
        row.get("type") ?? "",
        bitText ? Number.parseInt(bitText, 10) : 0,
      ),
    );
  }
  return tags;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      out.push(cell);
      cell = "";
    } else cell += c;
  }
  out.push(cell);
  return out;
}

/** Tags from JSON text: `{"name": {"db": N, "offset": M, "type": "T", "bit": B}, ...}`. */
export function loadJson(text: string): Map<string, Tag> {
  const data = JSON.parse(text) as Record<
    string,
    { db: number | string; offset: number | string; type: string; bit?: number | string }
  >;
  const tags = new Map<string, Tag>();
  for (const [name, info] of Object.entries(data)) {
    tags.set(name, makeTag(name, Number(info.db), String(info.offset), info.type, Number(info.bit ?? 0)));
  }
  return tags;
}
