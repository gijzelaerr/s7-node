/**
 * The server's ISO connection, as python-snap7's `Server._handle_client` runs it over a
 * `ServerISOConnection`: a COTP connection request answered with a confirmation, then S7 PDUs
 * reassembled from COTP data frames, each answer sent in one data frame.
 */

/** What `_parse_cotp_cr` keeps of a connection request. */
export interface IsoParams {
  dstRef: number;
  tpduSize: number;
  calling?: Buffer;
  called?: Buffer;
}

const be16 = (n: number): number[] => [(n >> 8) & 0xff, n & 0xff];
const val16 = (b: ArrayLike<number>, i: number): number => (b[i] ?? 0) * 256 + (b[i + 1] ?? 0);

/** `_parse_cotp_cr`: only the TPDU type is checked; a parameter running past the end stops the walk. */
export function parseCr(payload: Uint8Array): IsoParams | undefined {
  if (payload.length < 7 || payload[1] !== 0xe0) return undefined;
  const iso: IsoParams = { dstRef: val16(payload, 4), tpduSize: 0x0a };
  let at = 7;
  while (payload.length - at >= 2) {
    const code = payload[at];
    const len = payload[at + 1];
    at += 2;
    if (payload.length - at < len) break;
    const value = Buffer.from(payload.subarray(at, at + len));
    at += len;
    if (code === 0xc0) {
      if (value.length === 1 && value[0] >= 7 && value[0] <= 13) iso.tpduSize = value[0];
    } else if (code === 0xc1) iso.calling = value;
    else if (code === 0xc2) iso.called = value;
  }
  return iso;
}

/** A TPKT frame around PAYLOAD. */
export function tpkt(payload: ArrayLike<number>): Buffer {
  return Buffer.concat([Buffer.from([3, 0, ...be16(payload.length + 4)]), Buffer.from(Array.from(payload))]);
}

/** `_build_cotp_cc` in a TPKT frame; undefined where the length indicator does not fit a byte. */
export function ccBytes(iso: IsoParams): Buffer | undefined {
  const params = [0xc0, 1, iso.tpduSize];
  if (iso.calling !== undefined) params.push(0xc1, iso.calling.length & 0xff, ...iso.calling);
  if (iso.called !== undefined) params.push(0xc2, iso.called.length & 0xff, ...iso.called);
  if (6 + params.length > 255) return undefined;
  return tpkt([6 + params.length, 0xd0, ...be16(iso.dstRef), ...be16(1), 0, ...params]);
}

/** `_build_cotp_dc` in a TPKT frame. */
export function dcBytes(iso: IsoParams): Buffer {
  return tpkt([5, 0xc0, ...be16(iso.dstRef), ...be16(1)]);
}

/** The most bytes one PDU may be reassembled from. */
export const MAX_REASSEMBLED = 1024 * 1024;

/** `send_data`: one data frame; undefined where the TPKT length does not fit 16 bits. */
export function dataFrame(data: Uint8Array): Buffer | undefined {
  if (data.length + 7 > 65535) return undefined;
  return tpkt([2, 0xf0, 0x80, ...data]);
}

/** One TPKT frame from a byte stream. */
export type FrameRead = { kind: "frame"; payload: Buffer; rest: Buffer } | { kind: "more" } | { kind: "error" };

/** Read one TPKT frame as `accept_connection` does (a length below 4 is refused). */
export function readTpkt(stream: Buffer): FrameRead {
  if (stream.length < 4) return { kind: "more" };
  if (stream[0] !== 3) return { kind: "error" };
  const len = val16(stream, 2);
  if (len < 4) return { kind: "error" };
  if (stream.length - 4 < len - 4) return { kind: "more" };
  return { kind: "frame", payload: stream.subarray(4, len), rest: stream.subarray(len) };
}

/** What `receive_data` does with one data frame. */
export type DataStep =
  | { kind: "fragment"; eot: boolean; fragment: Buffer; rest: Buffer }
  | { kind: "disconnect"; rest: Buffer }
  | { kind: "close" }
  | { kind: "more" };

/** One frame as `receive_data` reads it (at least three COTP bytes; the length indicator is not checked). */
export function readDataFrame(stream: Buffer): DataStep {
  if (stream.length < 4) return { kind: "more" };
  const len = val16(stream, 2);
  if (stream[0] !== 3 || len <= 4) return { kind: "close" };
  if (stream.length - 4 < len - 4) return { kind: "more" };
  const frame = stream.subarray(4, len);
  const rest = stream.subarray(len);
  if (frame.length < 3) return { kind: "close" };
  if (frame[1] === 0x80) return { kind: "disconnect", rest };
  if (frame[1] !== 0xf0) return { kind: "close" };
  return { kind: "fragment", eot: (frame[2] & 0x80) !== 0, fragment: Buffer.from(frame.subarray(3)), rest };
}
