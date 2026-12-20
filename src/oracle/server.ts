/** Oracle answers for the server emulator kinds: one job at a time (`serverjob`) and a whole TCP conversation (`serversession`). */

import { servePdu, type ServerArea, type ServerClock, type ServerState } from "../server/core.js";
import { ccBytes, dataFrame, dcBytes, parseCr, readDataFrame, readTpkt, MAX_REASSEMBLED } from "../server/session.js";
import { type Answer, REJECT, bytesHex, fromHex, nat } from "./util.js";

function parseArea(text: string): ServerArea | undefined {
  const f = text.split(".");
  if (f.length !== 4) return undefined;
  const code = nat(f[0]);
  const index = nat(f[1]);
  const data = fromHex(f[3]);
  if (code === undefined || index === undefined || data === undefined) return undefined;
  return { code: code & 0xff, index, data: Buffer.from(data), readOnly: f[2] === "1" };
}

function parseState(
  cpuText: string,
  clockText: string,
  areas: string,
): { state: ServerState; now: ServerClock } | undefined {
  const cpu = nat(cpuText);
  const c = clockText.split(".").map(nat);
  if (cpu === undefined || c.length !== 8 || c.some((x) => x === undefined)) return undefined;
  const [year, month, day, hour, minute, second, millisecond, weekday] = c as number[];
  const mem: ServerArea[] = [];
  for (const a of areas === "-" ? [] : areas.split(",")) {
    const area = parseArea(a);
    if (area === undefined) return undefined;
    mem.push(area);
  }
  return { state: { cpu: cpu & 0xff, mem }, now: { year, month, day, hour, minute, second, millisecond, weekday } };
}

function showAreas(mem: ServerArea[]): string {
  return mem.length === 0
    ? "-"
    : mem.map((a) => `${a.code}.${a.index}.${a.readOnly ? 1 : 0}.${bytesHex(a.data)}`).join(",");
}

/** `_handle_client` on the bytes one client sends: what the server sends back. */
function session(now: ServerClock, s: ServerState, input: Buffer): Buffer {
  const out: Buffer[] = [];
  const first = readTpkt(input);
  if (first.kind !== "frame") return Buffer.alloc(0);
  const iso = parseCr(first.payload);
  const cc = iso === undefined ? undefined : ccBytes(iso);
  if (iso === undefined || cc === undefined) return Buffer.alloc(0);
  out.push(cc);
  let stream = first.rest;
  for (;;) {
    let acc = Buffer.alloc(0);
    let pdu: Buffer | undefined;
    for (;;) {
      const step = readDataFrame(stream);
      if (step.kind === "more" || step.kind === "close") break;
      if (step.kind === "disconnect") {
        out.push(dcBytes(iso));
        break;
      }
      stream = step.rest;
      if (acc.length + step.fragment.length > MAX_REASSEMBLED) break;
      acc = Buffer.concat([acc, step.fragment]);
      if (step.eot) {
        pdu = acc;
        break;
      }
    }
    if (pdu === undefined) break;
    let ok = true;
    for (const frame of servePdu(now, s, pdu)) {
      const bytes = dataFrame(frame);
      if (bytes === undefined) {
        ok = false;
        break;
      }
      out.push(bytes);
    }
    if (!ok) break;
  }
  return Buffer.concat(out);
}

export function answerServer(parts: string[]): Answer | undefined {
  const [kind] = parts;
  if (kind !== "serverjob" && kind !== "serversession") return undefined;
  if (parts.length !== 5) return REJECT;
  const parsed = parseState(parts[1], parts[2], parts[3]);
  if (parsed === undefined) return REJECT;
  const { state, now } = parsed;
  if (kind === "serverjob") {
    const pdus: Buffer[] = [];
    for (const h of parts[4].split(",")) {
      const b = fromHex(h);
      if (b === undefined) return REJECT;
      pdus.push(b);
    }
    const sent = pdus.map((pdu) => {
      const frames = servePdu(now, state, pdu);
      return frames.length === 0 ? "-" : frames.map(bytesHex).join("+");
    });
    return ["accept", sent.join(";"), String(state.cpu), showAreas(state.mem)].join(" ");
  }
  const input = fromHex(parts[4]);
  if (input === undefined) return REJECT;
  const out = session(now, state, input);
  return ["accept", bytesHex(out), String(state.cpu), showAreas(state.mem)].join(" ");
}
