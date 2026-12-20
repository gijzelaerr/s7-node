#!/usr/bin/env node
/**
 * s7-cli: the command-line tool of s7-lean's command-line contract (docs/CLI.md in gijzelaerr/s7-lean),
 * so one harness can drive every port against the python-snap7 emulator.
 */

import { Client } from "../src/client.js";
import { Area, Block, Parameter } from "../src/types.js";

const USAGE = [
  "usage: s7-cli --host HOST [--port N] [--rack N] [--slot N] [--timeout-ms N]",
  "              [--allow-write] COMMAND",
  "",
  "--slot defaults to 2, the CPU slot of an S7-300/400; S7-1200 and S7-1500 CPUs are in slot 1.",
  "",
  "read-only commands:",
  "  read db DB START (SIZE | --as TYPE)   read bytes or one typed value from a data block",
  "  read (i|q|m) START (SIZE | --as TYPE) read inputs, outputs or markers",
  "  read (c|t) START COUNT                read COUNT counters or timers from number START",
  "  info                                  order code, CPU, CP and protection information",
  "  state                                 CPU operating state",
  "  clock                                 PLC date and time",
  "  blocks list                           block counts by type",
  "  blocks info TYPE NUMBER               block metadata",
  "",
  "commands that need --allow-write (they can change controller state):",
  "  write db DB START (HEXBYTES | --as TYPE VALUE)",
  "  write (i|q|m) START (HEXBYTES | --as TYPE VALUE)",
  "  cpu (stop | hot-start | cold-start)",
  "  blocks delete TYPE NUMBER",
  "",
  "TYPE: u8 i8 u16 i16 u32 i32 u64 i64 real lreal bit:N   (write: integer types only)",
  "BLOCKTYPE: ob db sdb fc sfc fb sfb",
  "",
  "WARNING: s7-node is unofficial and experimental. Do not use it on operating equipment",
  "without independent review.",
].join("\n");

/** A usage or argument error: printed as `error: ...`, exit status 1. */
class UsageError extends Error {}

const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const err = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

function message(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return String(e);
}

/** A nonnegative integer in decimal or with a 0x prefix. */
function number(label: string, text: string): bigint {
  const ok = /^0[xX][0-9a-fA-F]+$/.test(text) || /^[0-9]+$/.test(text);
  if (!ok) throw new UsageError(`${label} must be a nonnegative integer, got '${text}'`);
  return BigInt(text);
}

function intArg(label: string, text: string): number {
  const v = number(label, text);
  if (v > 0x7fffffffn) throw new UsageError(`${label} is too large: ${text}`);
  return Number(v);
}

function area(text: string): Area | undefined {
  return ({ i: Area.PE, q: Area.PA, m: Area.MK, db: Area.DB } as Record<string, Area>)[text];
}

function blockType(text: string): Block {
  const b = (
    {
      ob: Block.OB,
      db: Block.DB,
      sdb: Block.SDB,
      fc: Block.FC,
      sfc: Block.SFC,
      fb: Block.FB,
      sfb: Block.SFB,
    } as Record<string, Block>
  )[text];
  if (b === undefined) throw new UsageError(`unknown block type '${text}' (use ob db sdb fc sfc fb sfb)`);
  return b;
}

function bitIndex(type: string): number {
  const bit = intArg("bit index", type.slice(4));
  if (bit > 7) throw new UsageError("bit index must be 0-7");
  return bit;
}

function typeSize(type: string): number {
  switch (type) {
    case "u8":
    case "i8":
      return 1;
    case "u16":
    case "i16":
      return 2;
    case "u32":
    case "i32":
    case "real":
      return 4;
    case "u64":
    case "i64":
    case "lreal":
      return 8;
  }
  if (type.startsWith("bit:")) {
    bitIndex(type);
    return 1;
  }
  throw new UsageError(`unknown type '${type}'`);
}

function showValue(type: string, data: Buffer): string {
  switch (type) {
    case "u8":
      return String(data.readUInt8(0));
    case "i8":
      return String(data.readInt8(0));
    case "u16":
      return String(data.readUInt16BE(0));
    case "i16":
      return String(data.readInt16BE(0));
    case "u32":
      return String(data.readUInt32BE(0));
    case "i32":
      return String(data.readInt32BE(0));
    case "u64":
      return String(data.readBigUInt64BE(0));
    case "i64":
      return String(data.readBigInt64BE(0));
    case "real":
      return String(Number(data.readFloatBE(0).toPrecision(9)));
    case "lreal":
      return String(data.readDoubleBE(0));
    default:
      return ((data[0] >> bitIndex(type)) & 1) !== 0 ? "true" : "false";
  }
}

const INTEGER_TYPES: Record<string, [number, boolean]> = {
  u8: [1, false],
  i8: [1, true],
  u16: [2, false],
  i16: [2, true],
  u32: [4, false],
  i32: [4, true],
  u64: [8, false],
  i64: [8, true],
};

function encodeValue(type: string, text: string): Buffer {
  if (!/^-?[0-9]+$/.test(text)) throw new UsageError(`value must be an integer, got '${text}'`);
  const spec = INTEGER_TYPES[type];
  if (spec === undefined) throw new UsageError(`typed writes support integer types only, got '${type}'`);
  const [size, signed] = spec;
  const value = BigInt(text);
  const bits = BigInt(size * 8);
  const low = signed ? -(1n << (bits - 1n)) : 0n;
  const high = signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
  if (value < low || value > high) throw new UsageError(`${value} is out of range for ${type}`);
  const outBuf = Buffer.alloc(size);
  let v = BigInt.asUintN(size * 8, value);
  for (let i = size - 1; i >= 0; i--) {
    outBuf[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return outBuf;
}

function fromHex(text: string): Buffer {
  const digits = text.replace(/[ :]/g, "");
  if (digits.length % 2 !== 0) throw new UsageError("hex data must have an even number of digits");
  const bad = /[^0-9a-fA-F]/.exec(digits);
  if (bad !== null) throw new UsageError(`invalid hex digit '${bad[0]}'`);
  return Buffer.from(digits, "hex");
}

function bcd3(word: number): number {
  const ones = word & 0xf;
  const tens = (word >> 4) & 0xf;
  const hundreds = (word >> 8) & 0xf;
  return ones < 10 && tens < 10 && hundreds < 10 ? hundreds * 100 + tens * 10 + ones : -1;
}

const TIME_BASES = [10, 100, 1000, 10000];

async function counterTimer(client: Client, counters: boolean, startText: string, countText: string): Promise<void> {
  const start = intArg("START", startText);
  const count = intArg("COUNT", countText);
  const data = counters ? await client.ctRead(start, count) : await client.tmRead(start, count);
  for (let i = 0; i < Math.floor(data.length / 2); i++) {
    const word = data.readUInt16BE(2 * i);
    const value = bcd3(word);
    let decoded: string;
    if (value < 0) decoded = "not BCD";
    else if (counters) decoded = String(value);
    else {
      const base = TIME_BASES[(word >> 12) & 3];
      decoded = `${value * base} ms (${value} x ${base} ms)`;
    }
    out(`${counters ? "C" : "T"}${start + i} ${word.toString(16).padStart(4, "0")} ${decoded}`);
  }
}

/** A fixed-width text field without its trailing NULs and spaces. */
function text(field: Buffer): string {
  let end = field.length;
  while (end > 0 && (field[end - 1] === 0 || field[end - 1] === 0x20)) end--;
  return field.subarray(0, end).toString("latin1");
}

function isMutating(command: string[]): boolean {
  const first = command[0];
  return first === "write" || first === "cpu" || (first === "blocks" && command[1] === "delete");
}

interface Target {
  host: string;
  rack: number;
  slot: number;
  port: number;
  timeoutMs: number;
}

async function connect(t: Target): Promise<Client> {
  const client = new Client();
  client.setParam(Parameter.RecvTimeout, t.timeoutMs);
  client.connectTimeout = t.timeoutMs / 1000;
  await client.connect(t.host, t.rack, t.slot, t.port);
  return client;
}

function show(record: object): string {
  return JSON.stringify(record, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
}

async function info(client: Client, t: Target): Promise<number> {
  const labels = ["order code", "CPU information", "CP information", "protection"];
  const parts: ((c: Client) => Promise<object>)[] = [
    (c) => c.getOrderCode(),
    (c) => c.getCpuInfo(),
    (c) => c.getCpInfo(),
    (c) => c.getProtection(),
  ];
  const refused: string[] = [];
  let current = client;
  for (let i = 0; i < parts.length; i++) {
    try {
      out(show(await parts[i](current)));
    } catch (e) {
      err(`error: ${labels[i]}: ${message(e)}`);
      refused.push(labels[i]);
      if (!current.getConnected()) {
        if (current !== client) await current.disconnect();
        current = await connect(t);
      }
    }
  }
  if (current !== client) await current.disconnect();
  if (refused.length > 0) {
    err(`error: the controller refused: ${refused.join(", ")}`);
    return 1;
  }
  return 0;
}

async function command(client: Client, c: string[], t: Target): Promise<number> {
  const n = c.length;
  const verb = c[0];
  if (verb === "read" && n === 4 && (c[1] === "c" || c[1] === "t")) {
    await counterTimer(client, c[1] === "c", c[2], c[3]);
    return 0;
  }
  if ((verb === "read" || verb === "write") && n >= 2) {
    const a = area(c[1]);
    if (a === undefined)
      throw new UsageError(`unknown area '${c[1]}' (use db i q m${verb === "read" ? ", or c t START COUNT)" : ")"}`);
    let k = 2;
    let db = 0;
    if (a === Area.DB) {
      if (n <= k) throw new UsageError(USAGE);
      db = intArg("DB", c[k++]);
    }
    if (n <= k) throw new UsageError(USAGE);
    const start = intArg("START", c[k++]);
    const spec = c.slice(k);
    if (verb === "read") {
      if (spec.length === 1) {
        const size = intArg("SIZE", spec[0]);
        out(size === 0 ? "" : (await client.readArea(a, db, start, size)).toString("hex"));
      } else if (spec.length === 2 && spec[0] === "--as") {
        out(showValue(spec[1], await client.readArea(a, db, start, typeSize(spec[1]))));
      } else throw new UsageError(USAGE);
      return 0;
    }
    let payload: Buffer;
    if (spec.length === 1) payload = fromHex(spec[0]);
    else if (spec.length === 3 && spec[0] === "--as") payload = encodeValue(spec[1], spec[2]);
    else throw new UsageError(USAGE);
    if (payload.length > 0) await client.writeArea(a, db, start, payload);
    out(`wrote ${payload.length} byte(s); the controller acknowledged the write`);
    return 0;
  }
  switch (c.join(" ")) {
    case "info":
      return info(client, t);
    case "state": {
      const state = await client.getCpuState();
      out(`CpuState.${state === "S7CpuStatusRun" ? "running" : state === "S7CpuStatusStop" ? "stopped" : "unknown"}`);
      return 0;
    }
    case "clock":
      out(show(await client.getPlcDatetime()));
      return 0;
    case "blocks list": {
      const b = await client.listBlocks();
      out(
        `OB ${b.OBCount} FB ${b.FBCount} FC ${b.FCCount} SFB ${b.SFBCount} SFC ${b.SFCCount} DB ${b.DBCount} SDB ${b.SDBCount}`,
      );
      return 0;
    }
    case "cpu stop":
      await client.plcStop();
      out("stop acknowledged");
      return 0;
    case "cpu hot-start":
      await client.plcHotStart();
      out("hot start acknowledged");
      return 0;
    case "cpu cold-start":
      await client.plcColdStart();
      out("cold start acknowledged");
      return 0;
  }
  if (n === 4 && verb === "blocks" && c[1] === "info") {
    const b = await client.getBlockInfo(blockType(c[2]), intArg("NUMBER", c[3]));
    out(`number: ${b.BlkNumber}`);
    out(`block type (outer byte): ${b.BlkType}`);
    out(`sub block type: ${b.SubBlkType ?? 0}`);
    out(`language: ${b.BlkLang}`);
    out(`flags: ${b.BlkFlags}`);
    out(`MC7 size: ${b.MC7Size}`);
    out(`load size: ${b.LoadSize}`);
    out(`local data size: ${b.LocalData}`);
    out(`SBB size: ${b.SBBLength}`);
    out(`checksum: ${b.CheckSum}`);
    out(`version: ${b.Version}`);
    out(`code date (raw): ${b.CodeDate.toString("hex")}`);
    out(`interface date (raw): ${b.IntfDate.toString("hex")}`);
    out(`author: ${text(b.Author)}`);
    out(`family: ${text(b.Family)}`);
    out(`name: ${text(b.Header)}`);
    return 0;
  }
  if (n === 4 && verb === "blocks" && c[1] === "delete") {
    await client.delete(blockType(c[2]), intArg("NUMBER", c[3]));
    out("block deleted");
    return 0;
  }
  throw new UsageError(USAGE);
}

function value(args: string[], i: number, option: string): string {
  if (i >= args.length) throw new UsageError(`${option} needs a value\n\n${USAGE}`);
  return args[i];
}

/** Run one command line; resolves to the exit status. */
export async function run(args: string[]): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    out(USAGE);
    return 0;
  }
  let client: Client | undefined;
  try {
    let host: string | undefined;
    let port = 102n;
    let rack = 0;
    let slot = 2;
    let timeoutMs = 5000n;
    let allowWrite = false;
    let i = 0;
    for (; i < args.length; i++) {
      const a = args[i];
      if (a === "--host") host = value(args, ++i, a);
      else if (a === "--port") port = number("--port", value(args, ++i, a));
      else if (a === "--rack") rack = intArg("--rack", value(args, ++i, a));
      else if (a === "--slot") slot = intArg("--slot", value(args, ++i, a));
      else if (a === "--timeout-ms") timeoutMs = number("--timeout-ms", value(args, ++i, a));
      else if (a === "--allow-write") allowWrite = true;
      else break;
    }
    const cmd = args.slice(i);
    if (host === undefined) throw new UsageError(`--host is required\n\n${USAGE}`);
    if (port > 65535n) throw new UsageError("--port must be at most 65535");
    if (cmd.length === 0) throw new UsageError(USAGE);
    if (isMutating(cmd) && !allowWrite)
      throw new UsageError("this command can change controller state; repeat it with --allow-write");
    const t: Target = {
      host,
      rack,
      slot,
      port: Number(port),
      timeoutMs: Math.max(1, Number(timeoutMs > 0x7fffffffn ? 0x7fffffffn : timeoutMs)),
    };
    try {
      client = await connect(t);
    } catch (e) {
      if (slot !== 1) {
        err(`error: ${message(e)}`);
        err("hint: S7-1200 and S7-1500 CPUs are in slot 1; try --slot 1");
        return 1;
      }
      throw e;
    }
    return await command(client, cmd, t);
  } catch (e) {
    err(`error: ${message(e)}`);
    return 1;
  } finally {
    if (client !== undefined) {
      try {
        await client.disconnect();
      } catch {
        // already reported, or nothing to close
      }
    }
  }
}

process.exitCode = await run(process.argv.slice(2));
