/**
 * Decoders for SZL (System Status List) records, ported from python-snap7's snap7/szl.py. Each takes the
 * bytes `readSzl` returns, partial-list header (LENTHDR, N_DR) included. They are lenient like
 * python-snap7: a field the bytes do not reach keeps its default.
 */

import { S7ProtocolError } from "./errors.js";
import type { ProcessImagePartition, S7CpInfo, S7CpuInfo, S7OrderCode, S7Protection } from "./types.js";
import { checkDateTime, type S7DateTime } from "./util/values.js";

const u16 = (d: Uint8Array, o: number): number => (d[o] ?? 0) * 256 + (d[o + 1] ?? 0);
const u32 = (d: Uint8Array, o: number): number => u16(d, o) * 65536 + u16(d, o + 2);

function rstrip(d: Uint8Array, strip: number[]): Buffer {
  let end = d.length;
  while (end > 0 && strip.includes(d[end - 1])) end--;
  return Buffer.from(d.subarray(0, end));
}

/** What a fixed `c_char` field gives back: its bytes up to the first zero. */
function visible(d: Buffer): Buffer {
  const zero = d.indexOf(0);
  return zero < 0 ? d : d.subarray(0, zero);
}

const textField = (d: Uint8Array, a: number, b: number): Buffer =>
  d.length >= b ? visible(rstrip(d.subarray(a, b), [0])) : Buffer.alloc(0);

/** CPU identification (SZL 0x001C) with its text fields as bytes. */
export interface RawCpuInfo {
  ModuleTypeName: Buffer;
  SerialNumber: Buffer;
  ASName: Buffer;
  Copyright: Buffer;
  ModuleName: Buffer;
}

/** `parse_cpu_info_szl` with the texts as bytes. */
export function parseCpuInfoRaw(d: Uint8Array): RawCpuInfo {
  return {
    ASName: textField(d, 6, 30),
    ModuleName: textField(d, 40, 64),
    Copyright: textField(d, 108, 134),
    SerialNumber: textField(d, 142, 166),
    ModuleTypeName: textField(d, 176, 208),
  };
}

/** `parse_cpu_info_szl` (texts read as latin-1). */
export function parseCpuInfoSzl(d: Uint8Array): S7CpuInfo {
  const r = parseCpuInfoRaw(d);
  return {
    ModuleTypeName: r.ModuleTypeName.toString("latin1"),
    SerialNumber: r.SerialNumber.toString("latin1"),
    ASName: r.ASName.toString("latin1"),
    Copyright: r.Copyright.toString("latin1"),
    ModuleName: r.ModuleName.toString("latin1"),
  };
}

/**
 * `parse_cpu_state_szl` (SZL 0x0424): `S7CpuStatusRun` when the requested mode (low nibble of `bzu-id`) is 8,
 * `S7CpuStatusUnknown` for a zero byte, `S7CpuStatusStop` otherwise.
 */
export function parseCpuStateSzl(d: Uint8Array): "S7CpuStatusRun" | "S7CpuStatusStop" | "S7CpuStatusUnknown" {
  if (d.length < 8) throw new S7ProtocolError(`SZL 0x0424 reply too short for an operating mode: ${d.length} bytes`);
  const mode = d[7];
  if (mode === 0) return "S7CpuStatusUnknown";
  if ((mode & 0x0f) === 0x08) return "S7CpuStatusRun";
  return "S7CpuStatusStop";
}

/** `parse_cp_info_szl` (SZL 0x0131 index 1). */
export function parseCpInfoSzl(d: Uint8Array): S7CpInfo {
  return {
    MaxPduLength: d.length >= 8 ? u16(d, 6) : 0,
    MaxConnections: d.length >= 10 ? u16(d, 8) : 0,
    MaxMpiRate: d.length >= 14 ? u32(d, 10) : 0,
    MaxBusRate: d.length >= 18 ? u32(d, 14) : 0,
  };
}

/** `parse_protection_szl` (SZL 0x0232 index 4). */
export function parseProtectionSzl(d: Uint8Array): S7Protection {
  return {
    sch_schal: d.length >= 8 ? u16(d, 6) : 0,
    sch_par: d.length >= 10 ? u16(d, 8) : 0,
    sch_rel: d.length >= 12 ? u16(d, 10) : 0,
    bart_sch: d.length >= 14 ? u16(d, 12) : 0,
    anl_sch: d.length >= 16 ? u16(d, 14) : 0,
  };
}

/** An order code with the code as bytes. */
export interface RawOrderCode {
  OrderCode: Buffer;
  V1: number;
  V2: number;
  V3: number;
}

/**
 * `parse_order_code_szl` (SZL 0x0011) with the code as bytes. S7-1200/1500 answer with indexed records:
 * 0x0007 (installed firmware) wins, 0x0001/0x0002 are the fallback, 0x0081 (boot loader) is ignored.
 * S7-300 answer with text, where the code is found by its "6ES7" prefix.
 */
export function parseOrderCodeRaw(d: Uint8Array): RawOrderCode {
  const oc: RawOrderCode = { OrderCode: Buffer.alloc(0), V1: 0, V2: 0, V3: 0 };
  if (d.length < 4) return oc;
  const len = u16(d, 0);
  const ndr = u16(d, 2);
  if (len < 22 || ndr < 1 || 4 + len * ndr > d.length) return oc;
  let found = false;
  let has7 = false;
  for (let i = 0; i < ndr; i++) {
    const r = d.subarray(4 + i * len, 4 + i * len + len);
    if (r.length < 2) break;
    const id = u16(r, 0);
    if (id === 0x0001) {
      found = true;
      oc.OrderCode = rstrip(r.subarray(2, 22), [0, 0x20]);
      if (len >= 26 && !has7 && (r[23] !== 0 || r[24] !== 0)) [oc.V1, oc.V2, oc.V3] = [r[23], r[24], r[25]];
    } else if (id === 0x0002 && len >= 26 && oc.V1 === 0 && !has7) {
      found = true;
      [oc.V1, oc.V2, oc.V3] = [r[23], r[24], r[25]];
    } else if (id === 0x0007 && len >= 28) {
      found = true;
      [oc.V1, oc.V2, oc.V3] = [r[len - 3], r[len - 2], r[len - 1]];
      has7 = true;
    } else if (id === 0x0081) {
      found = true;
    }
  }
  if (!found) {
    const p = Buffer.from(d.subarray(4));
    const m = p.indexOf(Buffer.from("6ES7", "latin1"));
    if (m >= 0) {
      if (p.length >= m + 20) oc.OrderCode = rstrip(p.subarray(m, m + 20), [0, 0x20]);
      if (p.length >= m + 24) [oc.V1, oc.V2, oc.V3] = [p[m + 21], p[m + 22], p[m + 23]];
    }
  }
  oc.OrderCode = visible(oc.OrderCode);
  return oc;
}

/** `parse_order_code_szl`. */
export function parseOrderCodeSzl(d: Uint8Array): S7OrderCode {
  const r = parseOrderCodeRaw(d);
  return { OrderCode: r.OrderCode.toString("latin1"), V1: r.V1, V2: r.V2, V3: r.V3 };
}

export const DIAGNOSTIC_RECORD_SIZE = 20;

/** `diagnostic_buffer_records`: the records of an SZL 0x00A0 reply, after its header. */
export function diagnosticBufferRecords(d: Uint8Array): Buffer {
  if (d.length < 4) throw new S7ProtocolError(`SZL 0x00A0 reply too short for its header: ${d.length} bytes`);
  const recordLength = u16(d, 0);
  const recordCount = u16(d, 2);
  if (recordLength !== DIAGNOSTIC_RECORD_SIZE)
    throw new S7ProtocolError(`SZL 0x00A0 record length is ${recordLength}, expected ${DIAGNOSTIC_RECORD_SIZE}`);
  const end = 4 + recordCount * DIAGNOSTIC_RECORD_SIZE;
  if (d.length < end) {
    throw new S7ProtocolError(
      `SZL 0x00A0 announces ${recordCount} records but holds ${Math.floor((d.length - 4) / DIAGNOSTIC_RECORD_SIZE)}`,
    );
  }
  return Buffer.from(d.subarray(4, end));
}

/**
 * `szl_list_ids`: the SZL IDs of an SZL 0x0000 reply, two bytes each, after its header (`LENTHDR` 2, `N_DR`).
 */
export function szlListIds(d: Uint8Array): Buffer {
  if (d.length < 4) throw new S7ProtocolError(`SZL 0x0000 reply too short for its header: ${d.length} bytes`);
  const recordLength = u16(d, 0);
  const recordCount = u16(d, 2);
  if (recordLength !== 2) throw new S7ProtocolError(`SZL 0x0000 record length is ${recordLength}, expected 2`);
  const end = 4 + recordCount * 2;
  if (d.length < end) {
    throw new S7ProtocolError(`SZL 0x0000 announces ${recordCount} IDs but holds ${Math.floor((d.length - 4) / 2)}`);
  }
  return Buffer.from(d.subarray(4, end));
}

/** One diagnostic buffer entry. */
export interface DiagnosticEntry {
  event_id: number;
  /** The BCD time stamp to the second, or null when it is not a valid date and time. */
  timestamp: S7DateTime | null;
  /** The ten bytes of event information, as hex. */
  info: string;
  /** The eight time stamp bytes as sent. */
  timestampBytes: Buffer;
}

const bcd = (b: number): number => (b >> 4) * 10 + (b & 0x0f);

/** `_parse_bcd_timestamp`: year, month, day, hour, minute and second of a DATE_AND_TIME. */
export function parseBcdTimestamp(data: Uint8Array): S7DateTime {
  let year = bcd(data[0]);
  year += year < 90 ? 2000 : 1900;
  const t: S7DateTime = {
    year,
    month: bcd(data[1]),
    day: bcd(data[2]),
    hour: bcd(data[3]),
    minute: bcd(data[4]),
    second: bcd(data[5]),
    nanosecond: 0,
  };
  checkDateTime(t);
  return t;
}

/** `_parse_diagnostic_buffer`: the 20-byte records, newest first as the CPU sends them. */
export function parseDiagnosticBuffer(raw: Uint8Array): DiagnosticEntry[] {
  const entries: DiagnosticEntry[] = [];
  for (let at = 0; at + DIAGNOSTIC_RECORD_SIZE <= raw.length; at += DIAGNOSTIC_RECORD_SIZE) {
    const ts = Buffer.from(raw.subarray(at + 12, at + 20));
    let timestamp: S7DateTime | null;
    try {
      timestamp = parseBcdTimestamp(ts);
    } catch {
      timestamp = null;
    }
    entries.push({
      event_id: u16(raw, at),
      timestamp,
      info: Buffer.from(raw.subarray(at + 2, at + 12)).toString("hex"),
      timestampBytes: ts,
    });
  }
  return entries;
}

/**
 * `parse_process_image_partitions_szl`: the records of an SZL 0x0025, 0x0125 or 0x0225 reply, after its header
 * (`LENTHDR` 4, `N_DR`): partition, usage, OB and a reserved byte, which is not read.
 */
export function processImagePartitions(d: Uint8Array): ProcessImagePartition[] {
  if (d.length < 4) throw new S7ProtocolError(`SZL 0x0025 reply too short for its header: ${d.length} bytes`);
  const recordLength = u16(d, 0);
  const recordCount = u16(d, 2);
  if (recordLength !== 4) throw new S7ProtocolError(`SZL 0x0025 record length is ${recordLength}, expected 4`);
  const end = 4 + recordCount * 4;
  if (d.length < end) {
    throw new S7ProtocolError(
      `SZL 0x0025 announces ${recordCount} records but holds ${Math.floor((d.length - 4) / 4)}`,
    );
  }
  const out: ProcessImagePartition[] = [];
  for (let at = 4; at < end; at += 4) out.push({ partition: d[at]!, usage: d[at + 1]!, ob: d[at + 2]! });
  return out;
}
