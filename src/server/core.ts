/**
 * The server emulator's job handling, as python-snap7's `Server._process_request` answers one S7 PDU:
 * setup communication, read var and write var (one item or several), USER_DATA (block lists and info,
 * SZL, clock, passwords), PLC control, upload and download. The state is the CPU state, the registered
 * areas and one client's upload and download. No I/O: the socket server in server.ts drives it.
 *
 * s7-lean's LeanS7/Server.lean is the proved model of the same function; the conformance corpus checks
 * this port against it.
 */

/** A registered area: wire area code, DB number (index for other areas), bytes, and whether client writes are refused. */
export interface ServerArea {
  code: number;
  index: number;
  data: Buffer;
  readOnly: boolean;
}

/** The server's clock reading. Weekday 1 = Sunday to 7 = Saturday. */
export interface ServerClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
  weekday: number;
}

/** An upload in progress. */
interface Upload {
  blockNum: number;
  offset: number;
}

type Phase = "startAck" | "fragment" | "finish";

/** A download in progress. */
interface Download {
  blockNum: number;
  data: Buffer;
  maxSize: number;
  /** The MC7 size the request declared. */
  mc7: number;
  phase: Phase;
  sequence: number;
}

/** The CPU state (0 unknown, 4 STOP, 8 RUN), the areas, and one client's upload and download. */
export interface ServerState {
  cpu: number;
  mem: ServerArea[];
  upload?: Upload;
  download?: Download;
  /** Called for each read or write item. */
  hooks?: ItemHooks;
}

/**
 * One item a client read or wrote, or tried to: the wire area code, the DB number (0 for the other
 * areas), the first byte, the bit of a BIT item, the size in bytes, the word length and the item's
 * return code (0xFF: success).
 */
export interface SrvAccess {
  write: boolean;
  area: number;
  index: number;
  start: number;
  bit: number;
  size: number;
  wordLen: number;
  result: number;
}

/**
 * The calls the job handling makes for each read or write item. `rw`, when set, serves the items
 * instead of the areas: a read fills DATA (for a BIT item, the whole byte at `start`), a write gets
 * the bytes (for a BIT item, one byte holding 0 or 1); false answers "object does not exist".
 * `after` sees each answered item.
 */
export interface ItemHooks {
  rw?: (access: SrvAccess, data: Buffer) => boolean;
  after?: (access: SrvAccess) => void;
}

/** What one job did, for the server's event log and callbacks. */
export interface JobInfo {
  /** The S7 function code (or 0x07 << 8 | group for USER_DATA). */
  func: number;
  area?: number;
  index?: number;
  start?: number;
  size?: number;
  /** The item return code (0xFF for success). */
  result?: number;
}

const be16 = (n: number): number[] => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n: number): number[] => [...be16(Math.floor(n / 65536) & 0xffff), ...be16(n % 65536)];
const val16 = (b: ArrayLike<number>, i: number): number => (b[i] ?? 0) * 256 + (b[i + 1] ?? 0);

export function lookup(mem: ServerArea[], code: number, index: number): ServerArea | undefined {
  return mem.find((a) => a.code === code && a.index === index);
}

/** `_read_from_memory_area`. */
function readArea(mem: ServerArea[], code: number, index: number, start: number, count: number): [number, Buffer] {
  const a = lookup(mem, code, index);
  if (a === undefined) return [0x0a, Buffer.alloc(0)];
  if (start + count > a.data.length) return [0x05, Buffer.alloc(0)];
  return [0xff, Buffer.from(a.data.subarray(start, start + count))];
}

/** `_write_item_to_memory_area`. */
function writeItem(mem: ServerArea[], code: number, index: number, start: number, w: Buffer): number {
  const a = lookup(mem, code, index);
  if (a === undefined) return 0x0a;
  if (a.readOnly) return 0x03;
  if (start + w.length > a.data.length) return 0x05;
  w.copy(a.data, start);
  return 0xff;
}

/** `_write_bit_to_memory_area`. */
function writeBit(mem: ServerArea[], code: number, index: number, start: number, bit: number, w: Buffer): number {
  const a = lookup(mem, code, index);
  if (a === undefined) return 0x0a;
  if (a.readOnly) return 0x03;
  if (w.length === 0) return 0x07;
  if (start >= a.data.length) return 0x05;
  if ((w[0] & 1) === 1) a.data[start] |= 1 << bit;
  else a.data[start] &= ~(1 << bit) & 0xff;
  return 0xff;
}

const VALID_AREAS = new Set([0x81, 0x82, 0x83, 0x84, 0x1c, 0x1d]);

/** A parsed address specification (`_parse_address_specification`). */
interface Spec {
  wordLen: number;
  count: number;
  db: number;
  area: number;
  start: number;
  bit: number;
}

function parseSpec(b: Uint8Array): Spec | undefined {
  if (b.length !== 12 || !VALID_AREAS.has(b[8])) return undefined;
  const wl = b[3];
  const address = b[9] * 65536 + b[10] * 256 + b[11];
  return {
    wordLen: wl,
    count: val16(b, 4),
    db: val16(b, 6),
    area: b[8],
    start: wl === 0x1c || wl === 0x1d ? address * 2 : Math.floor(address / 8),
    bit: wl === 0x01 ? address % 8 : 0,
  };
}

const DEFAULT_SPEC: Spec = { wordLen: 0, count: 0, db: 0, area: 0x84, start: 0, bit: 0 };

const accessOf = (spec: Spec, write: boolean, size: number, result: number): SrvAccess => ({
  write,
  area: spec.area,
  index: spec.db,
  start: spec.start,
  bit: spec.bit,
  size,
  wordLen: spec.wordLen,
  result,
});

function readItem(mem: ServerArea[], h: ItemHooks | undefined, spec: Spec): [number, Buffer] {
  const count = byteCount(spec.wordLen, spec.count);
  let r: [number, Buffer];
  if (h?.rw !== undefined) {
    if (count > 65535) r = [0x05, Buffer.alloc(0)];
    else {
      const data = Buffer.alloc(count);
      r = h.rw(accessOf(spec, false, count, 0xff), data) ? [0xff, data] : [0x0a, Buffer.alloc(0)];
    }
  } else r = readArea(mem, spec.area, spec.db, spec.start, count);
  h?.after?.(accessOf(spec, false, count, r[0]));
  return r;
}

function writeOne(mem: ServerArea[], h: ItemHooks | undefined, spec: Spec, w: Buffer): number {
  const isBit = spec.wordLen === 0x01;
  let rc: number;
  if (h?.rw !== undefined) {
    if (isBit && w.length === 0) rc = 0x07;
    else {
      const data = isBit ? Buffer.from([w[0] & 1]) : Buffer.from(w);
      rc = h.rw(accessOf(spec, true, data.length, 0xff), data) ? 0xff : 0x0a;
    }
  } else
    rc = isBit
      ? writeBit(mem, spec.area, spec.db, spec.start, spec.bit, w)
      : writeItem(mem, spec.area, spec.db, spec.start, w);
  h?.after?.(accessOf(spec, true, isBit ? 1 : w.length, rc));
  return rc;
}

function byteCount(wordLen: number, count: number): number {
  if ([0x1d, 0x1c, 0x04, 0x05].includes(wordLen)) return count * 2;
  if ([0x06, 0x08, 0x07].includes(wordLen)) return count * 4;
  if (wordLen === 0x01) return 1;
  return count;
}

function specChunks(n: number, bytes: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    if (bytes.length - at < 12) break;
    out.push(bytes.subarray(at, at + 12));
    at += 12;
  }
  return out;
}

interface Request {
  pduType: number;
  sequence: number;
  parameters: Buffer;
  data: Buffer;
}

/** `_parse_request`: header with protocol ID 0x32, parameters and data exactly filling the PDU. */
function parseRequest(pdu: Buffer): Request | undefined {
  if (pdu.length < 10 || pdu[0] !== 0x32) return undefined;
  const pl = val16(pdu, 6);
  const dl = val16(pdu, 8);
  if (pdu.length - 10 !== pl + dl) return undefined;
  return {
    pduType: pdu[1],
    sequence: val16(pdu, 4),
    parameters: pdu.subarray(10, 10 + pl),
    data: pdu.subarray(10 + pl),
  };
}

/** The data bytes `_parse_data_section` finds in a write's data section. */
function sectionData(d: Buffer): Buffer {
  if (d.length < 4) return Buffer.alloc(0);
  const n = val16(d, 2);
  const take = [0x00, 0x03, 0x06, 0x07, 0x09].includes(d[1]) ? n : Math.floor(n / 8);
  return Buffer.from(d.subarray(4, 4 + take));
}

/** `_build_error_response`. */
export function errorReply(sequence: number, code: number): Buffer {
  return Buffer.from([0x32, 0x02, 0x00, 0x00, ...be16(sequence), 0, 0, 0, 0, (code >> 8) & 0xff, code & 0xff]);
}

function ackData(sequence: number, parameters: ArrayLike<number>, data: ArrayLike<number>): Buffer {
  return Buffer.concat([
    Buffer.from([0x32, 0x03, 0x00, 0x00, ...be16(sequence), ...be16(parameters.length), ...be16(data.length), 0, 0]),
    Buffer.from(Array.from(parameters)),
    Buffer.from(Array.from(data)),
  ]);
}

const bitOf = (b: number, bit: number): number => (b >> bit) & 1;

function readItemBytes(mem: ServerArea[], h: ItemHooks | undefined, spec: Spec, last: boolean): number[] | undefined {
  const [rc, data] = readItem(mem, h, spec);
  if (rc !== 0xff) return [rc, 0, 0, 0];
  if (spec.wordLen === 0x01) {
    const v = data.length > 0 ? bitOf(data[0], spec.bit) : 0;
    return [0xff, 0x03, 0x00, 0x01, v, ...(last ? [] : [0])];
  }
  if (data.length * 8 > 65535) return undefined;
  return [0xff, 0x04, ...be16(data.length * 8), ...data, ...(!last && data.length % 2 === 1 ? [0] : [])];
}

function handleRead(mem: ServerArea[], h: ItemHooks | undefined, r: Request, info: JobInfo): Buffer {
  const p = r.parameters;
  if (p.length >= 14 && p[1] > 1) {
    const specs = specChunks(p[1], p.subarray(2))
      .map(parseSpec)
      .filter((s): s is Spec => s !== undefined);
    const out: number[] = [];
    for (let i = 0; i < specs.length; i++) {
      const item = readItemBytes(mem, h, specs[i], i === specs.length - 1);
      if (item === undefined) return errorReply(r.sequence, 0x8000);
      out.push(...item);
    }
    if (out.length > 65535) return errorReply(r.sequence, 0x8000);
    return ackData(r.sequence, [0x04, specs.length & 0xff], out);
  }
  const spec = p.length >= 14 ? parseSpec(p.subarray(2, 14)) : undefined;
  if (spec === undefined) return errorReply(r.sequence, 0x8001);
  const size = byteCount(spec.wordLen, spec.count);
  const [rc, raw] = readItem(mem, h, spec);
  Object.assign(info, { area: spec.area, index: spec.db, start: spec.start, size, result: rc });
  const isBit = spec.wordLen === 0x01;
  const data = isBit && rc === 0xff ? (raw.length > 0 ? Buffer.from([bitOf(raw[0], spec.bit)]) : Buffer.alloc(0)) : raw;
  const ts = rc !== 0xff ? 0x00 : isBit ? 0x03 : 0x04;
  const len = isBit ? data.length : data.length * 8;
  if (len > 65535) return errorReply(r.sequence, 0x8000);
  return ackData(r.sequence, [0x04, 0x01], [rc, ts, ...be16(len), ...data]);
}

function handleWrite(mem: ServerArea[], h: ItemHooks | undefined, r: Request, info: JobInfo): Buffer {
  const p = r.parameters;
  if (p.length >= 14 && p[1] > 1) {
    const specs = specChunks(p[1], p.subarray(2)).map((c) => parseSpec(c) ?? DEFAULT_SPEC);
    const d = r.data;
    const rcs: number[] = [];
    let offset = 0;
    specs.forEach((spec, i) => {
      const last = i === specs.length - 1;
      if (offset + 4 > d.length) {
        rcs.push(0x07);
        return;
      }
      const ts = d[offset + 1] ?? 0;
      const len = val16(d, offset + 2);
      const n = [0x03, 0x07, 0x09].includes(ts) ? len : Math.floor(len / 8);
      const w = Buffer.from(d.subarray(offset + 4, offset + 4 + n));
      offset = offset + 4 + n + (!last && n % 2 === 1 ? 1 : 0);
      if (w.length !== n) {
        rcs.push(0x07);
        return;
      }
      rcs.push(writeOne(mem, h, spec, w));
    });
    return ackData(r.sequence, [0x05, specs.length & 0xff], rcs);
  }
  const spec = p.length >= 14 ? parseSpec(p.subarray(2, 14)) : undefined;
  if (spec === undefined) return errorReply(r.sequence, 0x8001);
  const w = sectionData(r.data);
  if (w.length === 0) return errorReply(r.sequence, 0x8001);
  const rc = writeOne(mem, h, spec, w);
  Object.assign(info, { area: spec.area, index: spec.db, start: spec.start, size: w.length, result: rc });
  return ackData(r.sequence, [0x05, 0x01], [rc]);
}

/** The largest PDU length the server negotiates. */
export const MAX_SERVER_PDU = 480;

function handleSetup(r: Request): Buffer {
  const pdu = r.parameters.length >= 8 ? val16(r.parameters, 6) : MAX_SERVER_PDU;
  return ackData(r.sequence, [0xf0, 0x00, 0x00, 0x01, 0x00, 0x01, ...be16(Math.min(pdu, MAX_SERVER_PDU))], []);
}

const toBcd = (n: number): number => (Math.floor(n / 10) * 16 + (n % 10)) & 0xff;
const fromBcd = (b: number): number | undefined => (b >> 4 > 9 || (b & 15) > 9 ? undefined : (b >> 4) * 10 + (b & 15));

/** The ten bytes `_handle_get_clock` answers with. */
export function clockBytes(now: ServerClock): number[] {
  return [
    0x00,
    now.year < 2000 ? 0x19 : 0x20,
    toBcd(now.year % 100),
    toBcd(now.month),
    toBcd(now.day),
    toBcd(now.hour),
    toBcd(now.minute),
    toBcd(now.second),
    toBcd(Math.floor(now.millisecond / 10)),
    ((now.millisecond % 10) * 16 + now.weekday) & 0xff,
  ];
}

const leapYear = (y: number): boolean => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const daysInMonth = (y: number, m: number): number =>
  m === 2 ? (leapYear(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;

/** Whether `_handle_set_clock` accepts these ten bytes. */
function clockValid(b: Uint8Array): boolean {
  if (b.length !== 10) return false;
  if (!(b[0] === 0 && (b[1] === 0x19 || b[1] === 0x20) && b[9] >> 4 <= 9 && (b[9] & 15) >= 1 && (b[9] & 15) <= 7))
    return false;
  const f = [b[8], b[2], b[3], b[4], b[5], b[6], b[7]].map(fromBcd);
  if (f.some((x) => x === undefined)) return false;
  const [, y, mo, d, h, mi, s] = f as number[];
  const year = y < 90 ? 2000 + y : 1900 + y;
  return mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(year, mo) && h <= 23 && mi <= 59 && s <= 59;
}

const isDigit = (b: number): boolean => b >= 0x30 && b <= 0x39;

/** `_ascii_decimal`: ASCII digits only. */
function asciiInt(raw: Uint8Array): number | undefined {
  if (raw.length === 0 || !raw.every(isDigit)) return undefined;
  return Number(Buffer.from(raw).toString("latin1"));
}

const ascii = (s: string): number[] => Array.from(Buffer.from(s, "latin1"));
const padTo = (n: number, pad: number, w: number[]): number[] => [...w, ...new Array<number>(n).fill(pad)].slice(0, n);

function place(d: number[], offset: number, w: number[]): number[] {
  return [...d.slice(0, offset), ...w, ...d.slice(offset + w.length)];
}

/** `_get_szl_data`. */
function szlData(cpu: number, id: number): number[] | undefined {
  switch (id) {
    case 0x001c: {
      let d = new Array<number>(210).fill(0);
      d = place(d, 6, padTo(24, 0, ascii("SNAP7-SERVER")));
      d = place(d, 40, padTo(24, 0, ascii("CPU 315-2 PN/DP")));
      d = place(d, 108, padTo(26, 0, ascii("Original Siemens Equipment")));
      d = place(d, 142, padTo(24, 0, ascii("S C-C2UR28922012")));
      return place(d, 176, padTo(32, 0, ascii("CPU 315-2 PN/DP")));
    }
    case 0x0011: {
      const mlfb = padTo(20, 0x20, ascii("6ES7 315-2EH14-0AB0"));
      return [
        ...be16(28),
        ...be16(3),
        ...be16(1),
        ...mlfb,
        0,
        0,
        0,
        1,
        0,
        0,
        ...be16(6),
        ...mlfb,
        0,
        0,
        0,
        1,
        0,
        0,
        ...be16(7),
        ...new Array<number>(20).fill(0x20),
        0,
        0,
        0x56,
        3,
        3,
        0,
      ];
    }
    case 0x0131:
      return [
        ...be16(40),
        ...be16(1),
        ...padTo(40, 0, [...be16(1), ...be16(480), ...be16(32), ...be32(12), ...be32(12)]),
      ];
    case 0x0232:
      return [...be16(12), ...be16(1), ...be16(4), ...be16(1), ...new Array<number>(8).fill(0)];
    case 0x0424: {
      const event = cpu === 8 ? 0x4302 : cpu === 4 ? 0x4304 : 0;
      return [...be16(20), ...be16(1), ...be16(event), 0xff, cpu, ...new Array<number>(16).fill(0)];
    }
    case 0x0000:
      // LENTHDR 2, N_DR 7, the IDs
      return [
        ...be16(2),
        ...be16(7),
        ...[0x00, 0x00, 0x00, 0x11, 0x00, 0x1c, 0x00, 0xa0, 0x01, 0x31, 0x02, 0x32, 0x04, 0x24],
      ];
    case 0x00a0:
      // the diagnostic buffer: one record, event 0x4302 at 2024-01-01 00:00:00.000 (a Monday)
      return [
        ...be16(20),
        ...be16(1),
        ...be16(0x4302),
        ...new Array<number>(10).fill(0),
        0x24,
        0x01,
        0x01,
        0,
        0,
        0,
        0,
        0x02,
      ];
    default:
      return undefined;
  }
}

/** `_build_userdata_error_response`. */
function userDataError(sequence: number, group: number, sub: number, seq: number, code: number): Buffer {
  return Buffer.from([
    0x32,
    0x07,
    0x00,
    0x00,
    ...be16(sequence),
    ...be16(12),
    ...be16(4),
    0x00,
    0x01,
    0x12,
    0x08,
    0x12,
    0x80 | group,
    sub,
    seq,
    0x00,
    0x00,
    ...be16(code),
    0x0a,
    0x00,
    0x00,
    0x00,
  ]);
}

/** `_build_userdata_success_response` (undefined data = null acknowledgement). */
function userDataReply(sequence: number, group: number, sub: number, seq: number, data: number[] | undefined): Buffer {
  let part: number[];
  if (data === undefined) part = [0x0a, 0x00, 0x00, 0x00];
  else if (data.length + 4 > 65535) return userDataError(sequence, group, sub, seq, 0x8000);
  else part = [0xff, 0x09, ...be16(data.length), ...data];
  return Buffer.from([
    0x32,
    0x07,
    0x00,
    0x00,
    ...be16(sequence),
    ...be16(12),
    ...be16(part.length),
    0x00,
    0x01,
    0x12,
    0x08,
    0x12,
    0x80 | group,
    sub,
    seq,
    0x00,
    0x00,
    0x00,
    0x00,
    ...part,
  ]);
}

const dbNumbers = (mem: ServerArea[]): number[] => mem.filter((a) => a.code === 0x84).map((a) => a.index);

class UserDataError extends Error {
  constructor(readonly code: number) {
    super(`USER_DATA error 0x${code.toString(16)}`);
  }
}

function listAll(mem: ServerArea[]): number[] {
  const n = dbNumbers(mem).length;
  if (n > 65535) throw new UserDataError(0x8000);
  return [0x38, 0x45, 0x43, 0x41, 0x42, 0x44, 0x46].flatMap((t) => [0x30, t, ...be16(t === 0x41 ? n : 0)]);
}

function listOfType(mem: ServerArea[], raw: Uint8Array): number[] {
  const target = raw.length >= 2 && raw[0] === 0x30 ? raw[1] : raw.length >= 1 ? raw[0] : 0x41;
  if (target !== 0x41) return [];
  const dbs = dbNumbers(mem).sort((a, b) => a - b);
  if (dbs.some((n) => n > 65535)) throw new UserDataError(0x8000);
  return dbs.flatMap((n) => [...be16(n), 0, 0]);
}

function blockInfoTarget(raw: Uint8Array): [number, number] {
  if (raw.length >= 2 && raw[0] === 0x30) {
    if (raw.length >= 8) return [raw[1], asciiInt(raw.subarray(2, 7)) ?? 1];
    if (raw.length >= 3) return [raw[0], val16(raw, 1)];
    return [0x41, 1];
  }
  if (raw.length >= 3) return [raw[0], val16(raw, 1)];
  return [0x41, 1];
}

function blockInfo(mem: ServerArea[], raw: Uint8Array): number[] {
  const [t, num] = blockInfoTarget(raw);
  if (t !== 0x41 || num < 0) throw new UserDataError(0x8104);
  const a = lookup(mem, 0x84, num);
  if (a === undefined) throw new UserDataError(0x8104);
  const size = a.data.length;
  if (num > 65535 || size > 65535) throw new UserDataError(0x8000);
  let d = new Array<number>(78).fill(0);
  d = place(d, 0, [0x30, 0x41]);
  d = place(d, 11, [0x41, ...be16(num), ...be32(size)]);
  d = place(d, 40, [...be16(size), ...ascii("SNAP7EMU"), ...ascii("EMULATOR"), ...ascii("DB")]);
  return place(d, 66, [1]);
}

/** What `_handle_userdata` answers: the data (undefined for the null acknowledgement), or throws UserDataError. */
function userDataAnswer(
  now: ServerClock,
  cpu: number,
  mem: ServerArea[],
  group: number,
  sub: number,
  data: Buffer,
): number[] | undefined {
  const need = (): Buffer => {
    if (data.length === 0) throw new UserDataError(0x8000);
    return sectionData(data);
  };
  if (group === 3) {
    if (sub === 1) return listAll(mem);
    if (sub === 2) return listOfType(mem, need());
    if (sub === 3) return blockInfo(mem, need());
    throw new UserDataError(0x8104);
  }
  if (group === 4) {
    const raw = need();
    const [id, index] = raw.length >= 4 ? [val16(raw, 0), val16(raw, 2)] : [0, 0];
    const d = szlData(cpu, id);
    if (d === undefined) throw new UserDataError(0x8104);
    return [...be16(id), ...be16(index), ...d];
  }
  if (group === 7) {
    if (sub === 1) return clockBytes(now);
    if (sub === 2) {
      if (clockValid(need())) return undefined;
      throw new UserDataError(0x8104);
    }
    throw new UserDataError(0x8104);
  }
  if (group === 5) return undefined;
  throw new UserDataError(0x8104);
}

function handleUserData(now: ServerClock, cpu: number, mem: ServerArea[], r: Request, info: JobInfo): Buffer {
  const p = r.parameters;
  if (p.length < 8) return userDataError(r.sequence, 0, 0, 0, 0x8104);
  const group = p[5] & 0x0f;
  const sub = p[6];
  const seq = p[7];
  info.func = (0x07 << 8) | group;
  try {
    return userDataReply(r.sequence, group, sub, seq, userDataAnswer(now, cpu, mem, group, sub, r.data));
  } catch (e) {
    if (e instanceof UserDataError) return userDataError(r.sequence, group, sub, seq, e.code);
    throw e;
  }
}

function occurs(needle: string, hay: Uint8Array): boolean {
  return Buffer.from(hay).includes(Buffer.from(needle, "latin1"));
}

/** Whether a PLC control job starts the CPU: all but copy RAM to ROM, compress and delete block. */
function controlStarts(params: Uint8Array): boolean {
  return (
    occurs("P_PROGRAM", params) || !(occurs("_MODU", params) || occurs("_GARB", params) || occurs("_DELE", params))
  );
}

const digits5 = (n: number): number[] => ascii(String(n).padStart(5, "0"));

function startUpload(s: ServerState, sequence: number, p: Buffer): Buffer {
  if (!(p.length === 18 && p[0] === 0x1d && p[8] === 9 && p[9] === 0x5f && p[10] === 0x30 && p[17] === 0x41))
    return errorReply(sequence, 0x8104);
  const num = asciiInt(p.subarray(12, 17));
  if (num === undefined) return errorReply(sequence, 0x8104);
  if (p[11] !== 0x41) return errorReply(sequence, 0xd209);
  const a = lookup(s.mem, 0x84, num);
  if (a === undefined) return errorReply(sequence, 0xd209);
  s.upload = { blockNum: num, offset: 0 };
  return ackData(
    sequence,
    [0x1d, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, ...digits5(36 + a.data.length + BLOCK_FOOTER_SIZE)],
    [],
  );
}

/** The footer an uploaded block ends with: Snap7's `TS7BlockFooter` (src/core/s7_types.h in davenardella/snap7). */
const BLOCK_FOOTER_SIZE = 56;

/** The largest upload fragment the server sends. */
const UPLOAD_FRAGMENT = 462;

function upload(s: ServerState, sequence: number, p: Buffer): Buffer {
  const u = s.upload;
  if (u === undefined) return errorReply(sequence, 0x8104);
  if (!(p.length === 8 && p[0] === 0x1e && p[7] === 1)) return errorReply(sequence, 0x8104);
  const code = lookup(s.mem, 0x84, u.blockNum)?.data ?? Buffer.alloc(0);
  const block = Buffer.concat([code, Buffer.alloc(BLOCK_FOOTER_SIZE)]);
  let header: number[] = [];
  if (u.offset === 0) {
    if (u.blockNum > 65535 || code.length > 65535) return errorReply(sequence, 0x8000);
    header = [
      0,
      0,
      1,
      0,
      5,
      0x0a,
      ...be16(u.blockNum),
      ...be32(36 + code.length + BLOCK_FOOTER_SIZE),
      ...new Array<number>(22).fill(0),
      ...be16(code.length),
    ];
  }
  const chunk = block.subarray(u.offset, u.offset + UPLOAD_FRAGMENT - header.length);
  const offset = u.offset + chunk.length;
  const payload = [...header, ...chunk];
  s.upload = { ...u, offset };
  return ackData(sequence, [0x1e, offset >= block.length ? 0 : 1], [...be16(payload.length), 0, 0xfb, ...payload]);
}

function endUpload(s: ServerState, sequence: number, p: Buffer): Buffer {
  const u = s.upload;
  if (u === undefined) return errorReply(sequence, 0x8104);
  if (!(p.length === 8 && p[0] === 0x1f && p[7] === 1)) return errorReply(sequence, 0x8104);
  const a = lookup(s.mem, 0x84, u.blockNum);
  if (a === undefined) return errorReply(sequence, 0x8000);
  if (u.offset < a.data.length + BLOCK_FOOTER_SIZE) return errorReply(sequence, 0x8104);
  s.upload = undefined;
  return ackData(sequence, [0x1f], []);
}

function requestDownload(s: ServerState, sequence: number, p: Buffer, dataSec: Buffer): Buffer {
  const ok =
    p.length === 32 &&
    [0x1a, 0, 1, 0, 0, 0, 0, 0].every((x, i) => p[i] === x) &&
    p[8] === 0x09 &&
    p[9] === 0x5f &&
    p[10] === 0x30 &&
    p[17] === 0x50 &&
    p[18] === 0x0d &&
    p[19] === 0x31 &&
    dataSec.length === 0;
  if (!ok) return errorReply(sequence, 0x8104);
  const num = asciiInt(p.subarray(12, 17));
  const declared = asciiInt(p.subarray(20, 26));
  const mc7 = asciiInt(p.subarray(26, 32));
  if (num === undefined || declared === undefined || mc7 === undefined) return errorReply(sequence, 0x8104);
  if (p[11] !== 0x41) return errorReply(sequence, 0x8104);
  const a = lookup(s.mem, 0x84, num);
  if (a === undefined || mc7 > declared) return errorReply(sequence, 0x8104);
  // Bytes that fit the DB are stored as they are; a larger download must be a block whose MC7 code fits.
  if (!(declared <= a.data.length || (mc7 <= a.data.length && declared >= mc7 + 36)))
    return errorReply(sequence, 0x8104);
  s.download = { blockNum: num, data: Buffer.alloc(0), maxSize: declared, mc7, phase: "startAck", sequence };
  return ackData(sequence, [0x1a], []);
}

/**
 * Whether downloaded bytes are a DB block: a compact header (format 1, language DB) declaring `mc7` bytes of MC7 code,
 * which the bytes hold after the header.
 */
function isBlock(data: Buffer, mc7: number): boolean {
  return data.length >= 36 + mc7 && data[2] === 1 && data[4] === 5 && val16(data, 34) === mc7;
}

/** What a download stores at the start of its DB: a block's MC7 code, other bytes as they are. */
function downloadedBytes(d: Download): Buffer {
  return isBlock(d.data, d.mc7) ? d.data.subarray(36, 36 + d.mc7) : d.data;
}

/** `_build_download_service_request`: ask for the next fragment (0x1B) or the end (0x1C). */
function serviceRequest(d: Download, func: number): Buffer {
  d.sequence = (d.sequence + 1) % 65536;
  const params = [func, 0, 0, 0, 0, 0, 0, 0, 0x09, 0x5f, 0x30, 0x41, ...digits5(d.blockNum), 0x50];
  return Buffer.from([0x32, 0x01, 0x00, 0x00, ...be16(d.sequence), ...be16(params.length), ...be16(0), ...params]);
}

function checkAck(d: Download, pdu: Buffer): [Buffer, Buffer] | undefined {
  const pl = val16(pdu, 6);
  const dl = val16(pdu, 8);
  if (
    pdu.length < 12 ||
    pdu[0] !== 0x32 ||
    pdu[1] !== 0x03 ||
    val16(pdu, 4) !== d.sequence ||
    val16(pdu, 10) !== 0 ||
    pdu.length !== 12 + pl + dl
  )
    return undefined;
  return [pdu.subarray(12, 12 + pl), pdu.subarray(12 + pl)];
}

/** `_handle_download_response`: the client's ACK_DATA to a service request; undefined is no reply. */
function downloadResponse(s: ServerState, pdu: Buffer): Buffer | undefined {
  const sequence = pdu.length >= 6 ? val16(pdu, 4) : 0;
  const reject = (): Buffer => {
    s.download = undefined;
    return errorReply(sequence, 0x8104);
  };
  const d = s.download;
  if (d === undefined) return reject();
  const ack = checkAck(d, pdu);
  if (ack === undefined) return reject();
  const [params, data] = ack;
  if (d.phase === "finish") {
    if (params.length !== 1 || params[0] !== 0x1c || data.length !== 0) return reject();
    const a = lookup(s.mem, 0x84, d.blockNum);
    const stored = downloadedBytes(d);
    if (a === undefined || d.data.length !== d.maxSize || stored.length > a.data.length) return reject();
    stored.copy(a.data, 0);
    s.download = undefined;
    return undefined;
  }
  if (d.phase === "startAck") return reject();
  if (params.length !== 2 || params[0] !== 0x1b || data.length < 4) return reject();
  const more = params[1];
  const payload = data.subarray(4);
  const size = d.data.length + payload.length;
  if (
    more > 1 ||
    val16(data, 2) !== 0xfb ||
    val16(data, 0) !== payload.length ||
    payload.length > UPLOAD_FRAGMENT ||
    size > d.maxSize ||
    (more === 0) !== (size === d.maxSize) ||
    (payload.length === 0 && more === 1)
  ) {
    return reject();
  }
  d.data = Buffer.concat([d.data, payload]);
  d.phase = more === 0 ? "finish" : "fragment";
  return serviceRequest(d, d.phase === "finish" ? 0x1c : 0x1b);
}

/** `Server._process_request` for one PDU: the reply (undefined = none), updating STATE. */
export function handlePdu(
  now: ServerClock,
  s: ServerState,
  pdu: Buffer,
  info: JobInfo = { func: 0 },
): Buffer | undefined {
  if (pdu.length >= 2 && pdu[1] === 0x03) {
    info.func = 0x1b;
    return downloadResponse(s, pdu);
  }
  const r = parseRequest(pdu);
  if (r === undefined) return undefined;
  if (s.download !== undefined) return errorReply(r.sequence, 0x8104);
  if (r.pduType === 0x07) return handleUserData(now, s.cpu, s.mem, r, info);
  if (r.parameters.length === 0) return undefined;
  const f = r.parameters[0];
  info.func = f;
  switch (f) {
    case 0xf0:
      return handleSetup(r);
    case 0x04:
      return handleRead(s.mem, s.hooks, r, info);
    case 0x05:
      return handleWrite(s.mem, s.hooks, r, info);
    case 0x28:
      if (controlStarts(r.parameters)) s.cpu = 8;
      return ackData(r.sequence, [0x28], []);
    case 0x29:
      s.cpu = 4;
      return ackData(r.sequence, [0x29], []);
    case 0x1d:
      return startUpload(s, r.sequence, r.parameters);
    case 0x1e:
      return upload(s, r.sequence, r.parameters);
    case 0x1f:
      return endUpload(s, r.sequence, r.parameters);
    case 0x1a:
      return requestDownload(s, r.sequence, r.parameters, r.data);
    case 0x1b:
    case 0x1c:
      return errorReply(r.sequence, 0x8104);
    default:
      return errorReply(r.sequence, 0x8001);
  }
}

/**
 * One turn of `_handle_client`: the frames the server sends for PDU (its reply, then the first fragment
 * request right after it acknowledges a download request).
 */
export function servePdu(now: ServerClock, s: ServerState, pdu: Buffer, info: JobInfo = { func: 0 }): Buffer[] {
  const reply = handlePdu(now, s, pdu, info);
  const sent = reply === undefined ? [] : [reply];
  const d = s.download;
  if (d !== undefined && d.phase === "startAck") {
    d.phase = "fragment";
    sent.push(serviceRequest(d, 0x1b));
  }
  return sent;
}

/** The clock reading of a Date in local time. */
export function clockOf(date: Date): ServerClock {
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
    millisecond: date.getMilliseconds(),
    weekday: date.getDay() + 1,
  };
}

/** The areas (wire code, DB number) a read or write job's items address, for the area locks; empty for others. */
export function itemAreas(pdu: Buffer): Array<[number, number]> {
  const r = parseRequest(pdu);
  if (r === undefined || r.pduType === 0x07 || r.parameters.length < 14) return [];
  if (r.parameters[0] !== 0x04 && r.parameters[0] !== 0x05) return [];
  return specChunks(Math.max(1, r.parameters[1]), r.parameters.subarray(2))
    .map(parseSpec)
    .filter((s): s is Spec => s !== undefined)
    .map((s) => [s.area, s.db]);
}
