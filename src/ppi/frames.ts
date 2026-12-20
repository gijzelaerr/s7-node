/**
 * S7-200 PPI serial frames and requests, as python-snap7's snap7/ppi.py writes and reads them. PPI frames
 * S7 PDUs with the PROFIBUS FDL telegrams SD1, SD2, SD3 and the short acknowledgement SC.
 */

import { S7ConnectionError, S7ProtocolError } from "../errors.js";

export const SC = 0xe5;
export const SD1 = 0x10;
export const SD2 = 0x68;
export const SD3 = 0xa2;
export const ED = 0x16;

/** A decoded PPI frame. */
export type PpiFrame =
  | { kind: "sc" }
  | { kind: "sd1"; destination: number; source: number; control: number }
  | { kind: "sd2" | "sd3"; destination: number; source: number; control: number; payload: Buffer };

/** `_checksum`: the sum of the body bytes modulo 256. */
export function checksum(body: Uint8Array): number {
  let sum = 0;
  for (const b of body) sum = (sum + b) & 0xff;
  return sum;
}

function validateStation(a: number): void {
  if (!Number.isInteger(a) || a < 0 || a > 126) throw new RangeError("PPI station address must be between 0 and 126");
}

function validateByte(c: number): void {
  if (!Number.isInteger(c) || c < 0 || c > 255) throw new RangeError("bytes must be in range(0, 256)");
}

/** `encode_sd1`. */
export function encodeSd1(destination: number, source: number, control: number): Buffer {
  validateStation(destination);
  validateStation(source);
  validateByte(control);
  return Buffer.from([SD1, destination, source, control, checksum(Buffer.from([destination, source, control])), ED]);
}

/** `encode_sd2`. */
export function encodeSd2(destination: number, source: number, control: number, payload: Uint8Array): Buffer {
  validateStation(destination);
  validateStation(source);
  validateByte(control);
  if (payload.length + 3 > 249) throw new RangeError("SD2 body exceeds the 249-byte limit");
  const body = Buffer.concat([Buffer.from([destination, source, control]), payload]);
  return Buffer.concat([Buffer.from([SD2, body.length, body.length, SD2]), body, Buffer.from([checksum(body), ED])]);
}

/** `encode_sd3`. */
export function encodeSd3(destination: number, source: number, control: number, payload: Uint8Array): Buffer {
  validateStation(destination);
  validateStation(source);
  if (payload.length !== 8) throw new RangeError("SD3 payload must contain exactly 8 bytes");
  validateByte(control);
  const body = Buffer.concat([Buffer.from([destination, source, control]), payload]);
  return Buffer.concat([Buffer.from([SD3]), body, Buffer.from([checksum(body), ED])]);
}

/** `decode_frame`. Throws S7ProtocolError for anything that is not exactly one frame. */
export function decodeFrame(frame: Uint8Array): PpiFrame {
  if (frame.length === 0) throw new S7ProtocolError("Empty PPI frame");
  const t = frame[0];
  const finish = (body: Uint8Array, k: number, e: number, kind: "sd1" | "sd2" | "sd3"): PpiFrame => {
    if (e !== ED) throw new S7ProtocolError("Invalid PPI end delimiter");
    if (k !== checksum(body)) throw new S7ProtocolError("Invalid PPI frame checksum");
    if (body.length < 3) throw new S7ProtocolError("PPI frame body is too short");
    const [destination, source, control] = body;
    if (kind === "sd1") return { kind, destination, source, control };
    return { kind, destination, source, control, payload: Buffer.from(body.subarray(3)) };
  };
  const tail = (from: number): [Uint8Array, number, number] | undefined => {
    if (frame.length - from < 2) return undefined;
    return [frame.subarray(from, frame.length - 2), frame[frame.length - 2], frame[frame.length - 1]];
  };
  if (t === SC) {
    if (frame.length === 1) return { kind: "sc" };
    throw new S7ProtocolError("SC acknowledgement must be exactly one byte");
  }
  if (t === SD1) {
    const s = tail(1);
    if (s === undefined || s[0].length !== 3) throw new S7ProtocolError("SD1 frame must be 6 bytes");
    return finish(s[0], s[1], s[2], "sd1");
  }
  if (t === SD2) {
    if (frame.length < 4) throw new S7ProtocolError("SD2 frame is too short");
    if (frame[1] !== frame[2] || frame[3] !== SD2)
      throw new S7ProtocolError("Invalid SD2 repeated length or delimiter");
    const s = tail(4);
    if (s === undefined || s[0].length !== frame[1]) throw new S7ProtocolError("SD2 length mismatch");
    return finish(s[0], s[1], s[2], "sd2");
  }
  if (t === SD3) {
    const s = tail(1);
    if (s === undefined || s[0].length !== 11) throw new S7ProtocolError("SD3 frame must be 14 bytes");
    return finish(s[0], s[1], s[2], "sd3");
  }
  throw new S7ProtocolError("Unknown PPI start delimiter");
}

/** The bytes of a frame (the encoders without their range checks). */
export function frameBytes(f: PpiFrame): Buffer {
  if (f.kind === "sc") return Buffer.from([SC]);
  const body = Buffer.concat([
    Buffer.from([f.destination, f.source, f.control]),
    f.kind === "sd1" ? Buffer.alloc(0) : f.payload,
  ]);
  if (f.kind === "sd1") return Buffer.from([SD1, ...body, checksum(body), ED]);
  if (f.kind === "sd2")
    return Buffer.concat([
      Buffer.from([SD2, body.length & 0xff, body.length & 0xff, SD2]),
      body,
      Buffer.from([checksum(body), ED]),
    ]);
  return Buffer.concat([Buffer.from([SD3]), body, Buffer.from([checksum(body), ED])]);
}

/** A byte source that reads exactly N bytes or fails with S7ConnectionError (a timeout). */
export interface ByteReader {
  read(n: number): Promise<Buffer>;
}

/**
 * `PPITransport._read_frame`: read the delimiter, then as many bytes as that frame type needs, and decode
 * them. A short read throws S7ConnectionError; bytes that are not a frame throw S7ProtocolError.
 */
export async function readFrame(port: ByteReader): Promise<PpiFrame> {
  const [t] = await port.read(1);
  if (t === SC) return { kind: "sc" };
  if (t === SD1) return decodeFrame(Buffer.concat([Buffer.from([t]), await port.read(5)]));
  if (t === SD2) {
    const head = await port.read(3);
    if (head[0] !== head[1] || head[2] !== SD2) throw new S7ProtocolError("Invalid SD2 repeated length or delimiter");
    const rest = await port.read(head[0] + 2);
    return decodeFrame(Buffer.concat([Buffer.from([t]), head, rest]));
  }
  if (t === SD3) return decodeFrame(Buffer.concat([Buffer.from([t]), await port.read(13)]));
  throw new S7ProtocolError(`Unknown PPI start delimiter 0x${t.toString(16).padStart(2, "0")}`);
}

/** A ByteReader over a fixed byte stream (tests, the oracle). */
export class StreamReader implements ByteReader {
  private at = 0;
  constructor(private readonly data: Uint8Array) {}

  async read(n: number): Promise<Buffer> {
    if (this.data.length - this.at < n) {
      this.at = this.data.length;
      throw new S7ConnectionError("PPI read timed out");
    }
    const out = Buffer.from(this.data.subarray(this.at, this.at + n));
    this.at += n;
    return out;
  }

  /** The bytes not read yet. */
  rest(): Buffer {
    return Buffer.from(this.data.subarray(this.at));
  }
}

/** The PPI areas of an S7-200. */
export enum PPIArea {
  S = "s",
  SM = "sm",
  AI = "ai",
  AQ = "aq",
  I = "i",
  Q = "q",
  M = "m",
  V = "v",
  C = "c",
  T = "t",
}

/** `_area_spec`: wire area, DB number and word length. */
export function areaSpec(area: PPIArea): [number, number, number] {
  switch (area) {
    case PPIArea.V:
      return [0x84, 1, 0x02];
    case PPIArea.AI:
      return [0x06, 0, 0x04];
    case PPIArea.AQ:
      return [0x07, 0, 0x04];
    case PPIArea.C:
      return [0x1e, 0, 0x1e];
    case PPIArea.T:
      return [0x1f, 0, 0x1f];
    case PPIArea.S:
      return [0x03, 0, 0x02];
    case PPIArea.SM:
      return [0x05, 0, 0x02];
    case PPIArea.I:
      return [0x81, 0, 0x02];
    case PPIArea.Q:
      return [0x82, 0, 0x02];
    case PPIArea.M:
      return [0x83, 0, 0x02];
  }
}

const elementAddressed = (wordLen: number): boolean => wordLen === 0x1e || wordLen === 0x1f;
/** Bytes per item of a word length. */
export const itemSize = (wordLen: number): number => (wordLen === 0x02 ? 1 : 2);

function checkStart(start: number, count: number, wordLen: number): void {
  if (!Number.isInteger(start) || start < 0) throw new RangeError(`start must be a non-negative integer, got ${start}`);
  const ok = elementAddressed(wordLen)
    ? start + count - 1 <= 0xffffff
    : start <= 0x1fffff && start + count * itemSize(wordLen) - 1 <= 0x1fffff;
  if (!ok) throw new RangeError("PPI start address out of range");
}

const be16 = (n: number): number[] => [(n >> 8) & 0xff, n & 0xff];

function addressSpec(area: PPIArea, start: number, count: number): number[] {
  const [code, db, wordLen] = areaSpec(area);
  const address = elementAddressed(wordLen) ? start : start * 8;
  return [
    0x0a,
    0x10,
    wordLen,
    ...be16(count),
    ...be16(db),
    code,
    (address >> 16) & 0xff,
    (address >> 8) & 0xff,
    address & 0xff,
  ];
}

/** The S7 PDU `PPIClient.read_area` sends for COUNT items. */
export function buildReadRequest(ref: number, area: PPIArea, start: number, count: number, pduLength: number): Buffer {
  const wordLen = areaSpec(area)[2];
  if (!Number.isInteger(count) || count < 1) throw new RangeError("count must be at least 1");
  if (count * itemSize(wordLen) + 18 > pduLength) throw new RangeError("PPI read exceeds the negotiated PDU size");
  checkStart(start, count, wordLen);
  return Buffer.from([
    0x32,
    0x01,
    0x00,
    0x00,
    ...be16(ref),
    0x00,
    0x0e,
    0x00,
    0x00,
    0x04,
    0x01,
    0x12,
    ...addressSpec(area, start, count),
  ]);
}

/** The S7 PDU `PPIClient.write_area` sends. */
export function buildWriteRequest(
  ref: number,
  area: PPIArea,
  start: number,
  data: Uint8Array,
  pduLength: number,
): Buffer {
  const wordLen = areaSpec(area)[2];
  const size = itemSize(wordLen);
  if (data.length === 0 || data.length % size !== 0)
    throw new RangeError("data length must be a non-zero multiple of the item size");
  if (data.length + 35 > pduLength) throw new RangeError("PPI write exceeds the negotiated PDU size");
  checkStart(start, data.length / size, wordLen);
  const head = [
    0x32,
    0x01,
    0x00,
    0x00,
    ...be16(ref),
    0x00,
    0x0e,
    ...be16(4 + data.length),
    0x05,
    0x01,
    0x12,
    ...addressSpec(area, start, data.length / size),
  ];
  return Buffer.concat([Buffer.from([...head, 0x00, 0x04, ...be16(data.length * 8)]), data]);
}

/** A serial link: frames go out with `write`, bytes come in through `read`. */
export interface PpiPort extends ByteReader {
  write(data: Buffer): Promise<void>;
}

/**
 * `PPITransport.exchange`: send PDU in an SD2 frame (control 0x6C), wait for the SC acknowledgement
 * (repeating the request after a read error, up to RETRIES times), then poll with SD1 frames whose control
 * byte toggles between 0x5C and 0x7C after every SC, for at most `2 * retries` reads, until the station
 * answers this master with an SD2 frame. Returns its payload.
 */
export async function exchange(
  port: PpiPort,
  station: number,
  localStation: number,
  retries: number,
  pdu: Uint8Array,
): Promise<Buffer> {
  const request = encodeSd2(station, localStation, 0x6c, pdu);
  for (let n = retries; ; n--) {
    if (n === 0) break;
    await port.write(request);
    let frame: PpiFrame;
    try {
      frame = await readFrame(port);
    } catch (e) {
      if (n === 1) throw e;
      continue;
    }
    if (frame.kind !== "sc") throw new S7ProtocolError(`expected an SC acknowledgement, got ${frame.kind}`);
    break;
  }
  let control = 0x5c;
  await port.write(encodeSd1(station, localStation, control));
  for (let n = 2 * retries; n > 0; n--) {
    let frame: PpiFrame;
    try {
      frame = await readFrame(port);
    } catch (e) {
      if (e instanceof S7ProtocolError) continue;
      throw e;
    }
    if (frame.kind === "sc") {
      control = control === 0x5c ? 0x7c : 0x5c;
      await port.write(encodeSd1(station, localStation, control));
      continue;
    }
    if (frame.kind === "sd2" && frame.destination === localStation && frame.source === station) return frame.payload;
    throw new S7ProtocolError(`unexpected PPI ${frame.kind} frame`);
  }
  throw new S7ConnectionError("no PPI reply from the station");
}
