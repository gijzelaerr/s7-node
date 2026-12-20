/**
 * Data block rows described by a text specification, ported from python-snap7's snap7/util/db.py.
 *
 * A specification lists one member a line: the byte index (`4`, or `0.3` for a BOOL), the name and the type,
 * as TIA Portal's data block view shows them:
 *
 * ```
 * 0.0    running     BOOL
 * 2      speed       INT
 * 4.0    name        STRING[20]
 * ```
 */

import { Area } from "../types.js";
import * as g from "./getters.js";
import * as s from "./setters.js";
import type { S7DateTime } from "./values.js";
import { PY_SPACE_CLASS, pyLstrip, pyStrip } from "./pytext.js";

const W = `[${PY_SPACE_CLASS}]`;
const NW = `[^${PY_SPACE_CLASS}]`;
const LINE = new RegExp(`^(\\p{Nd}+(?:\\.\\p{Nd}+)?)${W}+([^\\n]*?)${W}+(${NW}+)$`, "u");

/** One member of a specification. */
export interface SpecEntry {
  index: string;
  type: string;
}

/**
 * Parse a specification. A later line with the same name replaces the earlier one in place, as a Python
 * dict assignment does; empty lines and lines whose first non-blank character is `#` are skipped.
 */
export function parseSpecification(spec: string): Map<string, SpecEntry> {
  const out = new Map<string, SpecEntry>();
  for (const line of spec.split("\n")) {
    if (line === "" || pyLstrip(line).startsWith("#")) continue;
    const m = LINE.exec(pyStrip(line));
    if (m === null) continue;
    out.set(pyStrip(m[2]), { index: m[1], type: m[3] });
  }
  return out;
}

/** The integer part of an index such as `4`, `4.0` or ` 4.5 `. */
function byteOffset(index: string | number): number {
  if (typeof index === "number") return Math.trunc(index);
  const whole = pyStrip(index).split(".")[0];
  if (/^\p{Nd}+$/u.test(whole)) return Number.parseInt(toAsciiDigits(whole), 10);
  const value = Number.parseFloat(index);
  if (!Number.isFinite(value)) throw new RangeError(`invalid byte index '${index}'`);
  return Math.trunc(value);
}

function toAsciiDigits(text: string): string {
  return Array.from(text, (c) => {
    const code = c.codePointAt(0) ?? 0;
    if (c >= "0" && c <= "9") return c;
    // Unicode decimal digits come in runs of ten starting at a code point ending in 0 for most scripts.
    for (let zero = code; zero > code - 10; zero--) {
      if (/\p{Nd}/u.test(String.fromCodePoint(zero)) && !/\p{Nd}/u.test(String.fromCodePoint(zero - 1))) {
        return String(code - zero);
      }
    }
    return c;
  }).join("");
}

/** Where `Row.getValue` reads a member, with the row and layout offsets at 0: byte, and bit for a BOOL. */
export function rowOffset(entry: SpecEntry): [number, number | undefined] | undefined {
  if (entry.type.toUpperCase() === "BOOL") {
    const parts = entry.index.split(".");
    if (parts.length !== 2) return undefined;
    return [byteOffset(parts[0]), Number.parseInt(toAsciiDigits(parts[1]), 10)];
  }
  return [byteOffset(entry.index), undefined];
}

/** A value a row member can hold. */
export type RowValue =
  ReturnType<typeof g.getBool> | number | bigint | string | ReturnType<typeof g.getDt> | ReturnType<typeof g.getDate>;

/** What DB and Row need of a client. */
export interface RowClient {
  dbRead(dbNumber: number, start: number, size: number): Promise<Buffer>;
  dbWrite(dbNumber: number, start: number, data: Uint8Array): Promise<unknown>;
  readArea(area: Area, dbNumber: number, start: number, size: number): Promise<Buffer>;
  writeArea(area: Area, dbNumber: number, start: number, data: Uint8Array): Promise<unknown>;
}

const GETTERS: Record<string, (b: Uint8Array, i: number) => RowValue> = {
  REAL: g.getReal,
  DWORD: g.getDword,
  UDINT: g.getUdint,
  DINT: g.getDint,
  UINT: g.getUint,
  INT: g.getInt,
  WORD: g.getWord,
  BYTE: g.getByte,
  S5TIME: g.getS5time,
  DATE_AND_TIME: g.getDt,
  USINT: g.getUsint,
  SINT: g.getSint,
  TIME: g.getTime,
  DATE: g.getDate,
  TIME_OF_DAY: g.getTod,
  LREAL: g.getLreal,
  TOD: g.getTod,
  CHAR: g.getChar,
  WCHAR: g.getWchar,
  DTL: g.getDtl,
  DT: g.getDt,
  LINT: g.getLint,
  ULINT: g.getUlint,
  LWORD: g.getLword,
  LTIME: g.getLtime,
  LTOD: g.getLtod,
  LDT: g.getLdt,
};

/** One row of a data block: the members of a specification at an offset of a buffer. */
export class Row {
  readonly specification: Map<string, SpecEntry>;
  dbOffset: number;
  layoutOffset: number;
  rowSize: number;
  rowOffset: number;
  area: Area;
  private readonly source: Uint8Array | DB;

  constructor(
    source: Uint8Array | DB,
    specification: string,
    options: { rowSize?: number; dbOffset?: number; layoutOffset?: number; rowOffset?: number; area?: Area } = {},
  ) {
    this.source = source;
    this.specification = parseSpecification(specification);
    this.rowSize = options.rowSize ?? 0;
    this.dbOffset = options.dbOffset ?? 0;
    this.layoutOffset = options.layoutOffset ?? 0;
    this.rowOffset = options.rowOffset ?? 0;
    this.area = options.area ?? Area.DB;
  }

  /** The buffer the row reads and writes. */
  getBytearray(): Uint8Array {
    return this.source instanceof DB ? this.source.getBytearray() : this.source;
  }

  get(name: string): RowValue {
    const entry = this.specification.get(name);
    if (entry === undefined) throw new RangeError(`no member ${name}`);
    return this.getValue(entry.index, entry.type);
  }

  set(name: string, value: RowValue | Date): void {
    const entry = this.specification.get(name);
    if (entry === undefined) throw new RangeError(`no member ${name}`);
    this.setValue(entry.index, entry.type, value);
  }

  /** Every member's value. */
  export(): Record<string, RowValue> {
    const out: Record<string, RowValue> = {};
    for (const name of this.specification.keys()) out[name] = this.get(name);
    return out;
  }

  unchanged(data: Uint8Array): boolean {
    return Buffer.compare(Buffer.from(this.getBytearray()), Buffer.from(data)) === 0;
  }

  getOffset(byteIndex: string | number): number {
    return byteOffset(byteIndex) - this.layoutOffset + this.dbOffset;
  }

  getValue(byteIndex: string | number, type: string): RowValue {
    const data = this.getBytearray();
    const t = type.toUpperCase();
    if (t === "BOOL") {
      const parts = String(byteIndex).split(".");
      if (parts.length !== 2) throw new RangeError(`a BOOL needs a byte.bit index, got '${byteIndex}'`);
      return g.getBool(data, this.getOffset(parts[0]), Number.parseInt(parts[1], 10));
    }
    const offset = this.getOffset(byteIndex);
    const size = /\d+/.exec(t);
    if (t.startsWith("FSTRING")) {
      if (size === null) throw new RangeError("Max size could not be determinate.");
      return g.getFstring(data, offset, Number.parseInt(size[0], 10));
    }
    if (t.startsWith("STRING")) {
      if (size === null) throw new RangeError("Max size could not be determinate.");
      return g.getString(data, offset);
    }
    if (t.startsWith("WSTRING")) {
      if (size === null) throw new RangeError("Max size could not be determinate.");
      return g.getWstring(data, offset);
    }
    const getter = GETTERS[t];
    if (getter === undefined) throw new RangeError(`unsupported type ${type}`);
    return getter(data, offset);
  }

  setValue(byteIndex: string | number, type: string, value: RowValue | Date): void {
    const data = this.getBytearray();
    const t = type.toUpperCase();
    if (t === "BOOL" && typeof value === "boolean") {
      const parts = String(byteIndex).split(".");
      if (parts.length !== 2) throw new RangeError(`a BOOL needs a byte.bit index, got '${byteIndex}'`);
      s.setBool(data, this.getOffset(parts[0]), Number.parseInt(parts[1], 10), value);
      return;
    }
    const offset = this.getOffset(byteIndex);
    const size = /\d+/.exec(t);
    if (typeof value === "string") {
      if (t.startsWith("FSTRING") || t.startsWith("STRING") || t.startsWith("WSTRING")) {
        if (size === null) throw new RangeError("Max size could not be determinate.");
        const max = Number.parseInt(size[0], 10);
        if (t.startsWith("FSTRING")) s.setFstring(data, offset, value, max);
        else if (t.startsWith("STRING")) s.setString(data, offset, value, max);
        else s.setWstring(data, offset, value, max);
        return;
      }
      if (t === "CHAR") return void s.setChar(data, offset, value);
      if (t === "WCHAR") return void s.setWchar(data, offset, value);
      if (t === "TIME") return void s.setTime(data, offset, value);
      if (t === "S5TIME") return void s.setS5time(data, offset, value);
    }
    if (typeof value === "number" || typeof value === "bigint") {
      const n = value;
      switch (t) {
        case "REAL":
          return void s.setReal(data, offset, Number(n));
        case "LREAL":
          return void s.setLreal(data, offset, Number(n));
        case "DWORD":
          return void s.setDword(data, offset, Number(n));
        case "UDINT":
          return void s.setUdint(data, offset, Number(n));
        case "DINT":
          return void s.setDint(data, offset, Number(n));
        case "UINT":
          return void s.setUint(data, offset, Number(n));
        case "INT":
          return void s.setInt(data, offset, Number(n));
        case "WORD":
          return void s.setWord(data, offset, Number(n));
        case "BYTE":
          return void s.setByte(data, offset, Number(n));
        case "USINT":
          return void s.setUsint(data, offset, Number(n));
        case "SINT":
          return void s.setSint(data, offset, Number(n));
        case "LINT":
          return void s.setLint(data, offset, n);
        case "ULINT":
          return void s.setUlint(data, offset, n);
        case "LWORD":
          return void s.setLword(data, offset, n);
        case "TIME":
          return void s.setTime(data, offset, Number(n));
        case "S5TIME":
          return void s.setS5time(data, offset, Number(n));
        case "TIME_OF_DAY":
        case "TOD":
          return void s.setTod(data, offset, Number(n));
        case "LTIME":
          return void s.setLtime(data, offset, n);
        case "LTOD":
          return void s.setLtod(data, offset, n);
      }
    }
    if (typeof value === "object" && value !== null) {
      switch (t) {
        case "DATE":
          return void s.setDate(data, offset, value as { year: number; month: number; day: number });
        case "DTL":
          return void s.setDtl(data, offset, value as S7DateTime);
        case "LDT":
          return void s.setLdt(data, offset, value as S7DateTime);
        case "DATE_AND_TIME":
        case "DT":
          return void s.setDt(data, offset, value as S7DateTime);
      }
    }
    throw new RangeError(`cannot write ${String(value)} as ${type}`);
  }

  /** Write the row (from rowOffset on) to the PLC. */
  async write(client: RowClient): Promise<void> {
    if (!(this.source instanceof DB)) throw new TypeError("a row writes only as part of a DB");
    if (this.rowSize < 0) throw new RangeError("row_size must be greater equal zero.");
    let data = this.getBytearray().subarray(this.dbOffset, this.dbOffset + this.rowSize);
    let offset = this.dbOffset;
    if (this.rowOffset) {
      data = data.subarray(this.rowOffset);
      offset += this.rowOffset;
    }
    if (this.area === Area.DB) await client.dbWrite(this.source.dbNumber, offset, data);
    else await client.writeArea(this.area, 0, offset, data);
  }

  /** Read the row from the PLC into the DB's buffer. */
  async read(client: RowClient): Promise<void> {
    if (!(this.source instanceof DB)) throw new TypeError("a row reads only as part of a DB");
    if (this.rowSize < 0) throw new RangeError("row_size must be greater equal zero.");
    const data =
      this.area === Area.DB
        ? await client.dbRead(this.source.dbNumber, this.dbOffset, this.rowSize)
        : await client.readArea(this.area, 0, this.dbOffset, this.rowSize);
    this.getBytearray().set(data, this.dbOffset);
  }
}

/** A data block of SIZE rows of the same specification, indexed by row number or by an id field. */
export class DB {
  readonly dbNumber: number;
  readonly size: number;
  readonly rowSize: number;
  readonly idField: string | undefined;
  readonly dbOffset: number;
  readonly layoutOffset: number;
  readonly rowOffset: number;
  readonly area: Area;
  readonly specification: string;
  readonly index = new Map<string, Row>();
  private data: Uint8Array;

  constructor(
    dbNumber: number,
    data: Uint8Array,
    specification: string,
    rowSize: number,
    size: number,
    options: { idField?: string; dbOffset?: number; layoutOffset?: number; rowOffset?: number; area?: Area } = {},
  ) {
    this.dbNumber = dbNumber;
    this.data = data;
    this.specification = specification;
    this.rowSize = rowSize;
    this.size = size;
    this.idField = options.idField;
    this.dbOffset = options.dbOffset ?? 0;
    this.layoutOffset = options.layoutOffset ?? 0;
    this.rowOffset = options.rowOffset ?? 0;
    this.area = options.area ?? Area.DB;
    this.makeRows();
  }

  private makeRows(): void {
    for (let i = 0; i < this.size; i++) {
      const row = new Row(this, this.specification, {
        rowSize: this.rowSize,
        dbOffset: i * (this.rowSize + this.rowOffset) + this.dbOffset,
        layoutOffset: this.layoutOffset,
        rowOffset: this.rowOffset,
        area: this.area,
      });
      const key = this.idField ? String(row.get(this.idField)) : String(i);
      this.index.set(key, row);
    }
  }

  get(key: string): Row | undefined {
    return this.index.get(key);
  }

  get length(): number {
    return this.index.size;
  }

  [Symbol.iterator](): IterableIterator<[string, Row]> {
    return this.index.entries();
  }

  export(): Record<string, Record<string, RowValue>> {
    const out: Record<string, Record<string, RowValue>> = {};
    for (const [key, row] of this.index) out[key] = row.export();
    return out;
  }

  setData(data: Uint8Array): void {
    this.data = data;
  }

  getBytearray(): Uint8Array {
    return this.data;
  }

  /** Read every row from the PLC. */
  async read(client: RowClient): Promise<void> {
    if (this.rowSize < 0) throw new RangeError("row_size must be greater equal zero.");
    const total = this.size * (this.rowSize + this.rowOffset);
    const data =
      this.area === Area.DB
        ? await client.dbRead(this.dbNumber, this.dbOffset, total)
        : await client.readArea(this.area, 0, this.dbOffset, total);
    this.data.set(data, this.dbOffset);
    this.index.clear();
    this.makeRows();
  }

  /** Write every row to the PLC (row by row when a row offset is set). */
  async write(client: RowClient): Promise<void> {
    if (this.rowSize < 0) throw new RangeError("row_size must be greater equal zero.");
    if (this.rowOffset) {
      for (const row of this.index.values()) await row.write(client);
      return;
    }
    const total = this.size * (this.rowSize + this.rowOffset);
    const data = this.data.subarray(this.dbOffset, this.dbOffset + total);
    if (this.area === Area.DB) await client.dbWrite(this.dbNumber, this.dbOffset, data);
    else await client.writeArea(this.area, 0, this.dbOffset, data);
  }
}
