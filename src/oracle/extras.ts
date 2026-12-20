/** Oracle answers for LOGO!, Partner, PPI, PN-DCP, the read optimizer, the diagnostic buffer and SZL records. */

import { decodeVm, encodeVm, parseAddress, renderAddress, vmAccess } from "../logo/address.js";
import { WordLen } from "../types.js";
import {
  decodeAck,
  decodeBsend,
  decodeUsend,
  initialRecvState,
  recvLoop,
  type PartnerFrame,
} from "../partner/frames.js";
import {
  PPIArea,
  StreamReader,
  buildReadRequest,
  buildWriteRequest,
  decodeFrame as decodePpiFrame,
  encodeSd1,
  encodeSd2,
  encodeSd3,
  exchange,
  readFrame,
  type PpiFrame,
} from "../ppi/frames.js";
import { encodeIdentifyRequest, rawDeviceOf, responseFor } from "../discovery.js";
import { packetize, mergeItems, sortItems, type ReadItem } from "../optimizer.js";
import { parseCpInfoSzl, parseCpuInfoRaw, parseCpuStateSzl, parseOrderCodeRaw, parseProtectionSzl } from "../szl.js";
import { S7ConnectionError, S7ProtocolError } from "../errors.js";
import { type Answer, REJECT, bytesHex, fromHex, nat, toHex, utf8 } from "./util.js";

const verdict = (fields: string[]): Answer => ["accept", ...fields].join(" ").trimEnd();

const KIND_NAMES: Record<number, string> = {
  [WordLen.Bit]: "bit",
  [WordLen.Byte]: "byte",
  [WordLen.Word]: "word",
  [WordLen.DWord]: "dword",
};

function ppiFields(f: PpiFrame): string[] {
  if (f.kind === "sc") return ["sc", "-", "-", "-", "-"];
  if (f.kind === "sd1") return ["sd1", String(f.destination), String(f.source), String(f.control), "-"];
  return [f.kind, String(f.destination), String(f.source), String(f.control), bytesHex(f.payload)];
}

/** A collecting PPI port over a fixed byte stream. */
class RecordingPort extends StreamReader {
  readonly writes: Buffer[] = [];
  async write(data: Buffer): Promise<void> {
    this.writes.push(Buffer.from(data));
  }
}

const PPI_AREAS: Record<string, PPIArea> = {
  s: PPIArea.S,
  sm: PPIArea.SM,
  ai: PPIArea.AI,
  aq: PPIArea.AQ,
  i: PPIArea.I,
  q: PPIArea.Q,
  m: PPIArea.M,
  v: PPIArea.V,
  c: PPIArea.C,
  t: PPIArea.T,
};

/** Lean's String.toInt?. */
const leanInt = (t: string): bigint | undefined => (/^-?[0-9]+$/.test(t) ? BigInt(t) : undefined);

export async function answerExtras(parts: string[]): Promise<Answer | undefined> {
  const [kind] = parts;
  switch (kind) {
    case "logo": {
      if (parts.length !== 3) return REJECT;
      const text = fromHex(parts[1]);
      const address = text === undefined ? undefined : utf8(text);
      const data = fromHex(parts[2]);
      if (address === undefined || data === undefined) return REJECT;
      const a = parseAddress(address);
      const [offset, size] = vmAccess(a);
      const value = data.length === size ? String(decodeVm(a, data)) : "-";
      return verdict([
        KIND_NAMES[a.wordLen],
        String(a.start),
        String(offset),
        String(size),
        toHex(Buffer.from(renderAddress(a), "utf8")),
        value,
      ]);
    }
    case "logowrite": {
      if (parts.length !== 4) return REJECT;
      const text = fromHex(parts[1]);
      const address = text === undefined ? undefined : utf8(text);
      const value = leanInt(parts[2]);
      const cur = fromHex(parts[3]);
      if (address === undefined || value === undefined || cur === undefined || cur.length !== 1) return REJECT;
      const a = parseAddress(address);
      let v: number;
      if (a.wordLen === WordLen.Bit) v = value > 0n ? 1 : 0;
      else if (value < -(2n ** 40n) || value > 2n ** 40n) return REJECT;
      else v = Number(value);
      return verdict([String(vmAccess(a)[0]), toHex(encodeVm(a, v, cur[0]))]);
    }
    case "partner": {
      const data = fromHex(parts[1]);
      if (parts.length !== 2 || data === undefined) return REJECT;
      const u = decodeBsend(data);
      if (u === undefined) return REJECT;
      return verdict([
        String(u.pduRef),
        String(u.sequence),
        String(u.duRef),
        u.last ? "1" : "0",
        String(u.rId),
        u.blockLength === undefined ? "-" : String(u.blockLength),
        toHex(u.payload),
      ]);
    }
    case "partnerack": {
      const data = fromHex(parts[1]);
      if (parts.length !== 2 || data === undefined) return REJECT;
      const a = decodeAck(data);
      return a === undefined ? REJECT : verdict([String(a.pduRef), String(a.sequence), String(a.errorCode)]);
    }
    case "usend": {
      const data = fromHex(parts[1]);
      if (parts.length !== 2 || data === undefined) return REJECT;
      const f = decodeUsend(data);
      return f === undefined ? REJECT : verdict([String(f.pduRef), String(f.rId), ...f.items.map(bytesHex)]);
    }
    case "bsendrecv": {
      if (parts.length !== 3) return REJECT;
      const counter = nat(parts[1]);
      const frames: PartnerFrame[] = [];
      for (const h of parts[2] === "-" ? [] : parts[2].split(",")) {
        const data = fromHex(h);
        if (data === undefined) return REJECT;
        const u = decodeBsend(data);
        if (u !== undefined) frames.push({ kind: "bsend", unit: u });
        else {
          const f = decodeUsend(data);
          if (f === undefined) return REJECT;
          frames.push({ kind: "usend", frame: f });
        }
      }
      if (counter === undefined) return REJECT;
      let result;
      try {
        result = recvLoop(initialRecvState(counter), frames);
      } catch {
        return "accept error";
      }
      const o = result.outcome;
      const outcome = o.kind === "block" ? `block:${bytesHex(o.data)}` : o.kind;
      const acks = result.state.acks.length === 0 ? "-" : result.state.acks.map(([r, q]) => `${r}.${q}`).join(",");
      return verdict([outcome, acks, String(result.state.counter)]);
    }
    case "ppiframe": {
      const data = fromHex(parts[1]);
      if (parts.length !== 2 || data === undefined) return REJECT;
      return verdict(ppiFields(decodePpiFrame(data)));
    }
    case "ppiread": {
      const data = fromHex(parts[1]);
      if (parts.length !== 2 || data === undefined) return REJECT;
      const port = new StreamReader(data);
      try {
        const f = await readFrame(port);
        return verdict([...ppiFields(f), bytesHex(port.rest())]);
      } catch (e) {
        return verdict(["error", e instanceof S7ConnectionError ? "timeout" : "protocol", bytesHex(port.rest())]);
      }
    }
    case "ppiencode": {
      if (parts.length !== 6) return REJECT;
      const data = fromHex(parts[5]);
      const [d, s, c] = [nat(parts[2]), nat(parts[3]), nat(parts[4])];
      if (data === undefined || d === undefined || s === undefined || c === undefined) return REJECT;
      const out =
        parts[1] === "sd1"
          ? encodeSd1(d, s, c)
          : parts[1] === "sd2"
            ? encodeSd2(d, s, c, data)
            : parts[1] === "sd3"
              ? encodeSd3(d, s, c, data)
              : undefined;
      return out === undefined ? REJECT : verdict([bytesHex(out)]);
    }
    case "ppiexchange": {
      if (parts.length !== 6) return REJECT;
      const [st, lo, r] = [nat(parts[1]), nat(parts[2]), nat(parts[3])];
      const pdu = fromHex(parts[4]);
      const stream = fromHex(parts[5]);
      if (st === undefined || lo === undefined || r === undefined || pdu === undefined || stream === undefined)
        return REJECT;
      const port = new RecordingPort(stream);
      let res: string;
      try {
        res = `ok:${bytesHex(await exchange(port, st, lo, r, pdu))}`;
      } catch (e) {
        res = e instanceof S7ConnectionError ? "connection" : e instanceof S7ProtocolError ? "protocol" : "value";
      }
      const writes = port.writes.length === 0 ? "-" : port.writes.map(bytesHex).join(",");
      return verdict([writes, res, bytesHex(port.rest())]);
    }
    case "ppireq": {
      if (parts.length !== 7) return REJECT;
      const [, op, refText, areaText, startText, arg, pduText] = parts;
      const ref = nat(refText);
      const area = Object.hasOwn(PPI_AREAS, areaText) ? PPI_AREAS[areaText] : undefined;
      const start = nat(startText);
      const pdu = nat(pduText);
      if (ref === undefined || area === undefined || start === undefined || pdu === undefined) return REJECT;
      if (op === "read") {
        const count = nat(arg);
        if (count === undefined) return REJECT;
        return verdict([bytesHex(buildReadRequest(ref, area, start, count, pdu))]);
      }
      if (op === "write") {
        const data = fromHex(arg);
        if (data === undefined) return REJECT;
        return verdict([bytesHex(buildWriteRequest(ref, area, start, data, pdu))]);
      }
      return REJECT;
    }
    case "dcpidentify": {
      if (parts.length !== 4) return REJECT;
      const dst = fromHex(parts[1]);
      const src = fromHex(parts[2]);
      const xid = nat(parts[3]);
      if (dst === undefined || src === undefined || xid === undefined) return REJECT;
      return verdict([bytesHex(encodeIdentifyRequest(dst, src, xid))]);
    }
    case "dcpresponse": {
      if (parts.length !== 4) return REJECT;
      const mac = fromHex(parts[1]);
      const xid = nat(parts[2]);
      const data = fromHex(parts[3]);
      if (mac === undefined || xid === undefined || data === undefined) return REJECT;
      const f = responseFor(mac, xid, data);
      if (f === undefined) return "accept ignored";
      const d = rawDeviceOf(f);
      return verdict(["device", ...[d.name, d.ip, d.netmask, d.gateway, d.family, d.mac].map(bytesHex)]);
    }
    case "optimize": {
      if (parts.length !== 6) return REJECT;
      const [g, m, pdu, k] = parts.slice(1, 5).map(nat);
      if (g === undefined || m === undefined || pdu === undefined || k === undefined) return REJECT;
      const items: ReadItem[] = [];
      for (const [n, spec] of (parts[5] === "-" ? [] : parts[5].split(",")).entries()) {
        const f = spec.split(".").map(nat);
        if (f.length !== 5 || f.some((x) => x === undefined)) return REJECT;
        const [area, db, offset, bit, length] = f as number[];
        items.push({ area, dbNumber: db, byteOffset: offset, bitOffset: bit, byteLength: length, index: n });
      }
      const packets = packetize(mergeItems(sortItems(items), g, m), pdu, Math.max(k, 1));
      if (k === 0)
        return verdict(
          packetize(mergeItems(sortItems(items), g, m), pdu, Number.MAX_SAFE_INTEGER)
            .flatMap((p) => p.blocks.map((b) => [b]))
            .map(showPacket),
        );
      return verdict(packets.map((p) => showPacket(p.blocks)));
    }
    case "diagbuf": {
      const data = fromHex(parts[1]);
      if (parts.length !== 2 || data === undefined || data.length < 4) return REJECT;
      const len = data.readUInt16BE(0);
      const count = data.readUInt16BE(2);
      const body = data.subarray(4);
      if (body.length !== len * count || len !== 20) return REJECT;
      const out: string[] = [];
      for (let at = 0; at < body.length; at += 20) {
        out.push(
          `${body.readUInt16BE(at)}:${toHex(body.subarray(at + 2, at + 12))}:${toHex(body.subarray(at + 12, at + 20))}`,
        );
      }
      return verdict(out);
    }
    case "szlrecord": {
      const d = fromHex(parts[1]);
      if (parts.length !== 2 || d === undefined) return REJECT;
      const c = parseCpuInfoRaw(d);
      let state: string;
      try {
        const s = parseCpuStateSzl(d);
        state = s === "S7CpuStatusRun" ? "run" : s === "S7CpuStatusStop" ? "stop" : "unknown";
      } catch {
        state = "raise";
      }
      const cp = parseCpInfoSzl(d);
      const o = parseOrderCodeRaw(d);
      const p = parseProtectionSzl(d);
      return verdict([
        [c.ModuleTypeName, c.SerialNumber, c.ASName, c.Copyright, c.ModuleName].map(bytesHex).join(":"),
        state,
        `${cp.MaxPduLength}:${cp.MaxConnections}:${cp.MaxMpiRate}:${cp.MaxBusRate}`,
        `${bytesHex(o.OrderCode)}:${o.V1}:${o.V2}:${o.V3}`,
        `${p.sch_schal}:${p.sch_par}:${p.sch_rel}:${p.bart_sch}:${p.anl_sch}`,
      ]);
    }
    default:
      return undefined;
  }
}

function showPacket(
  blocks: { area: number; dbNumber: number; startOffset: number; byteLength: number; items: ReadItem[] }[],
): string {
  return blocks
    .map((b) => `${b.area}.${b.dbNumber}.${b.startOffset}.${b.byteLength}.${b.items.map((i) => i.index).join("+")}`)
    .join("/");
}
