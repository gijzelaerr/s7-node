/**
 * Partner (peer-to-peer) BSEND/BRCV and USEND/URCV frames, as python-snap7's snap7/partner.py builds them:
 * S7 USERDATA PDUs of function group 6. A BSEND block longer than one PDU is split into data units, each
 * acknowledged before the next; USEND sends one to four data blocks in one PDU without acknowledgement.
 */

/** One BSEND data unit. */
export interface BsendUnit {
  /** The S7 header's PDU reference, which the acknowledgement echoes. */
  pduRef: number;
  /** 0 in the first data unit of a block; the acknowledged sequence number after it. */
  sequence: number;
  /** The data-unit reference shared by every fragment of one block. */
  duRef: number;
  /** No data unit of this block follows. */
  last: boolean;
  /** The R-ID that pairs BSEND with BRCV. */
  rId: number;
  /** The length of the whole block, carried by the first data unit only. */
  blockLength: number | undefined;
  payload: Buffer;
}

/** A BSEND acknowledgement. */
export interface BsendAck {
  pduRef: number;
  sequence: number;
  errorCode: number;
}

/** One USEND frame. */
export interface UsendFrame {
  pduRef: number;
  rId: number;
  items: Buffer[];
}

const be16 = (n: number): number[] => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n: number): number[] => [...be16(Math.floor(n / 65536)), ...be16(n % 65536)];

/** `_build_partner_data_pdu`. */
export function encodeBsend(u: BsendUnit): Buffer {
  const varSpec = [0x12, 0x06, 0x13, 0x00, ...be32(u.rId), ...(u.blockLength === undefined ? [] : be16(u.blockLength))];
  const data = Buffer.concat([
    Buffer.from([0xff, 0x09, ...be16(varSpec.length + u.payload.length), ...varSpec]),
    u.payload,
  ]);
  const params = [
    0x00,
    0x01,
    0x12,
    0x08,
    0x12,
    0x46,
    0x01,
    u.sequence & 0xff,
    u.duRef & 0xff,
    u.last ? 0x00 : 0x01,
    0x00,
    0x00,
  ];
  return Buffer.concat([
    Buffer.from([0x32, 0x07, 0x00, 0x00, ...be16(u.pduRef), ...be16(12), ...be16(data.length), ...params]),
    data,
  ]);
}

const val16 = (b: Uint8Array, i: number): number => b[i] * 256 + b[i + 1];
const val32 = (b: Uint8Array, i: number): number => val16(b, i) * 65536 + val16(b, i + 2);

function matches(b: Uint8Array, at: number, expected: number[]): boolean {
  if (b.length < at + expected.length) return false;
  return expected.every((x, i) => b[at + i] === x);
}

/** The strict reading of a BSEND data frame; undefined when it is not one. */
export function decodeBsend(b: Uint8Array): BsendUnit | undefined {
  if (b.length < 10 || !matches(b, 0, [0x32, 0x07, 0x00, 0x00])) return undefined;
  if (val16(b, 6) !== 12) return undefined;
  const dataLength = val16(b, 8);
  if (b.length - 10 !== 12 + dataLength) return undefined;
  if (!matches(b, 10, [0x00, 0x01, 0x12, 0x08, 0x12, 0x46, 0x01]) || b.length < 34) return undefined;
  const seq = b[17];
  const du = b[18];
  const lastByte = b[19];
  if (!matches(b, 20, [0x00, 0x00, 0xff, 0x09]) || !matches(b, 26, [0x12, 0x06, 0x13, 0x00])) return undefined;
  if (val16(b, 24) + 4 !== dataLength) return undefined;
  if (lastByte > 1) return undefined;
  const rId = val32(b, 30);
  const base = { pduRef: val16(b, 4), sequence: seq, duRef: du, last: lastByte === 0, rId };
  if (seq === 0) {
    if (b.length < 36) return undefined;
    return { ...base, blockLength: val16(b, 34), payload: Buffer.from(b.subarray(36)) };
  }
  return { ...base, blockLength: undefined, payload: Buffer.from(b.subarray(34)) };
}

/** `_build_partner_ack`, with the error code a field. */
export function encodeAck(a: BsendAck): Buffer {
  return Buffer.from([
    0x32,
    0x07,
    0x00,
    0x00,
    ...be16(a.pduRef),
    0x00,
    0x0c,
    0x00,
    0x04,
    0x00,
    0x01,
    0x12,
    0x08,
    0x12,
    0x86,
    0x01,
    a.sequence & 0xff,
    0x00,
    0x00,
    ...be16(a.errorCode),
    0x0a,
    0x00,
    0x00,
    0x00,
  ]);
}

/** The strict reading of a BSEND acknowledgement. */
export function decodeAck(b: Uint8Array): BsendAck | undefined {
  if (b.length !== 26) return undefined;
  if (
    !matches(b, 0, [0x32, 0x07, 0x00, 0x00]) ||
    !matches(b, 6, [0x00, 0x0c, 0x00, 0x04, 0x00, 0x01, 0x12, 0x08, 0x12, 0x86, 0x01])
  )
    return undefined;
  if (!matches(b, 18, [0x00, 0x00]) || !matches(b, 22, [0x0a, 0x00, 0x00, 0x00])) return undefined;
  return { pduRef: val16(b, 4), sequence: b[17], errorCode: val16(b, 20) };
}

/** `_build_partner_data_pdu_u`. */
export function encodeUsend(f: UsendFrame): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0x02, ...be16(f.items.length)])];
  f.items.forEach((x, i) => {
    parts.push(Buffer.from([0x00, 0x04, ...be16(x.length * 8)]), x);
    if (i + 1 < f.items.length && x.length % 2 === 1) parts.push(Buffer.from([0x00]));
  });
  const data = Buffer.concat(parts);
  const head = [
    0x32,
    0x07,
    0x00,
    0x00,
    ...be16(f.pduRef),
    ...be16(10),
    ...be16(data.length),
    0x00,
    0x01,
    0x12,
    0x06,
    0x13,
    0x00,
    ...be32(f.rId),
  ];
  return Buffer.concat([Buffer.from(head), data]);
}

/** The strict reading of a USEND frame. */
export function decodeUsend(b: Uint8Array): UsendFrame | undefined {
  if (b.length < 24) return undefined;
  if (
    !matches(b, 0, [0x32, 0x07, 0x00, 0x00]) ||
    !matches(b, 10, [0x00, 0x01, 0x12, 0x06, 0x13, 0x00]) ||
    !matches(b, 20, [0xff, 0x02])
  )
    return undefined;
  if (val16(b, 6) !== 10) return undefined;
  const rest = b.subarray(24);
  if (rest.length + 4 !== val16(b, 8)) return undefined;
  const count = val16(b, 22);
  if (count < 1 || count > 4) return undefined;
  const items: Buffer[] = [];
  let at = 0;
  for (let n = count; n > 0; n--) {
    if (!matches(rest, at, [0x00, 0x04]) || rest.length < at + 4) return undefined;
    const bits = val16(rest, at + 2);
    if (bits % 8 !== 0) return undefined;
    const len = bits / 8;
    at += 4;
    if (rest.length - at < len) return undefined;
    const x = Buffer.from(rest.subarray(at, at + len));
    at += len;
    items.push(x);
    if (n === 1) {
      if (at !== rest.length) return undefined;
    } else if (x.length % 2 === 1) {
      if (rest[at] !== 0x00 || at >= rest.length) return undefined;
      at += 1;
    }
  }
  return { pduRef: val16(b, 4), rId: val32(b, 16), items };
}

/** `b_send`'s split of DATA for a negotiated PDU size: the first unit `pdu - 36` bytes, the others `pdu - 34`. */
export function bsendChunks(pduSize: number, data: Buffer): Buffer[] {
  const first = Math.max(pduSize - 36, 0);
  const rest = Math.max(pduSize - 34, 0);
  if (data.length <= first) return [data];
  const out = [data.subarray(0, first)];
  let at = first;
  while (data.length - at > rest && rest > 0) {
    out.push(data.subarray(at, at + rest));
    at += rest;
  }
  out.push(data.subarray(at));
  return out;
}

/** `_next_bsend_param_sequence`: the counter plus one, modulo 256, never 0. */
export function nextSequence(counter: number): number {
  const n = (counter + 1) % 256;
  return n === 0 ? 1 : n;
}

/** A frame `_b_recv_loop` reads. */
export type PartnerFrame = { kind: "bsend"; unit: BsendUnit } | { kind: "usend"; frame: UsendFrame };

/** The state of a BSEND reception. */
export interface RecvState {
  fragmented: boolean;
  acc: Buffer;
  total: number;
  counter: number;
  /** Acknowledgements sent: PDU reference and sequence number. */
  acks: [number, number][];
}

export type RecvOutcome =
  { kind: "block"; data: Buffer } | { kind: "usend"; frame: UsendFrame } | { kind: "incomplete" };

/** A reception that has not started, with the sequence counter at COUNTER. */
export function initialRecvState(counter: number): RecvState {
  return { fragmented: false, acc: Buffer.alloc(0), total: 0, counter, acks: [] };
}

/**
 * One step of `_b_recv_loop`: the state after FRAME and, when the loop ends, its outcome. Throws an Error
 * where python-snap7 raises.
 */
export function recvStep(st: RecvState, frame: PartnerFrame): { state: RecvState; outcome?: RecvOutcome } {
  if (frame.kind === "usend") {
    if (st.fragmented) throw new Error("Received u_send data during a fragmented `bsend` reception");
    return { state: st, outcome: { kind: "usend", frame: frame.frame } };
  }
  const u = frame.unit;
  const counter = u.sequence === 0 ? nextSequence(st.counter) : st.counter;
  const seq = u.sequence === 0 ? counter : u.sequence;
  const total = u.sequence === 0 ? (u.blockLength ?? 0) : st.total;
  const acks: [number, number][] = [...st.acks, [u.pduRef, seq]];
  if (u.last) {
    const received = st.fragmented ? Buffer.concat([st.acc, u.payload]) : u.payload;
    const reassembled = st.fragmented ? received : st.acc;
    if (st.fragmented && total !== received.length) throw new Error("Incorrect bsend-lenght");
    if (reassembled.length > 65534 || received.length > 65534) throw new Error("BSEND block too long");
    if (total < reassembled.length) throw new Error("BSEND block longer than announced");
    return {
      state: { fragmented: st.fragmented, acc: reassembled, total, counter, acks },
      outcome: { kind: "block", data: received },
    };
  }
  const acc = Buffer.concat([st.acc, u.payload]);
  if (acc.length > 65534 || u.payload.length > 65534) throw new Error("BSEND block too long");
  if (total < acc.length) throw new Error("BSEND block longer than announced");
  return { state: { fragmented: true, acc, total, counter, acks } };
}

/** `_b_recv_loop` over a list of frames. */
export function recvLoop(st: RecvState, frames: PartnerFrame[]): { outcome: RecvOutcome; state: RecvState } {
  let state = st;
  for (const frame of frames) {
    const r = recvStep(state, frame);
    state = r.state;
    if (r.outcome !== undefined) return { outcome: r.outcome, state };
  }
  return { outcome: { kind: "incomplete" }, state };
}
