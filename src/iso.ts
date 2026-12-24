/**
 * TPKT (RFC 1006) and COTP (ISO 8073 class 0) codecs, without I/O. Ported from python-snap7's
 * snap7/connection.py.
 */

import { S7ConnectionError } from "./errors.js";
import { type RoutingTarget, buildRoutingTsaps } from "./routing.js";

/** TPDU size exponents (size = 2^value bytes). */
export enum TPDUSize {
  S_128 = 0x07,
  S_256 = 0x08,
  S_512 = 0x09,
  S_1024 = 0x0a,
  S_2048 = 0x0b,
  S_4096 = 0x0c,
  S_8192 = 0x0d,
}

export const COTP_CR = 0xe0;
export const COTP_CC = 0xd0;
export const COTP_DR = 0x80;
export const COTP_DC = 0xc0;
export const COTP_DT = 0xf0;
export const COTP_ED = 0x10;
export const COTP_AK = 0x60;
export const COTP_EA = 0x20;
export const COTP_RJ = 0x50;
export const COTP_ER = 0x70;

export const COTP_PARAM_PDU_SIZE = 0xc0;
export const COTP_PARAM_CALLING_TSAP = 0xc1;
export const COTP_PARAM_CALLED_TSAP = 0xc2;

/** A TPKT frame around a payload. */
export function buildTpkt(payload: Uint8Array): Buffer {
  const length = payload.length + 4;
  if (length < 7 || length > 65535) throw new S7ConnectionError("Invalid TPKT length: expected 7..65535 bytes");
  const head = Buffer.from([3, 0, length >> 8, length & 0xff]);
  return Buffer.concat([head, payload]);
}

/** A COTP data TPDU (last unit) around an S7 PDU. */
export function buildCotpDt(data: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([2, COTP_DT, 0x80]), data]);
}

/** The S7 PDU in a COTP data TPDU. */
export function parseCotpData(tpdu: Uint8Array): Buffer {
  if (tpdu.length < 3) throw new S7ConnectionError("Invalid COTP DT: too short");
  if (tpdu[0] !== 2) throw new S7ConnectionError("Invalid COTP DT header length");
  if (tpdu[2] & 0x7f) throw new S7ConnectionError("Invalid Class 0 COTP TPDU number");
  if (tpdu[1] !== COTP_DT) throw new S7ConnectionError(`Expected COTP DT, got 0x${tpdu[1].toString(16)}`);
  return Buffer.from(tpdu.subarray(3));
}

/** Whether a COTP data TPDU is the last one of its S7 PDU (the end-of-transmission bit). */
export function isLastDataUnit(tpdu: Uint8Array): boolean {
  return (tpdu[2] & 0x80) !== 0;
}

/** Options of a COTP connection request. */
export interface ConnectionRequestOptions {
  srcRef: number;
  localTsap: number;
  /** A 2-byte TSAP, or a variable-length one such as `SIMATIC-ROOT-HMI`. */
  remoteTsap: number | Uint8Array;
  tpduSize: number;
  /** A routed connection: the target travels in 28-byte TSAPs. */
  routing?: RoutingTarget;
}

/** The COTP connection request TPDU (without TPKT). */
export function buildCotpCr(options: ConnectionRequestOptions): Buffer {
  const base = Buffer.alloc(7);
  base[1] = COTP_CR;
  base.writeUInt16BE(0, 2);
  base.writeUInt16BE(options.srcRef & 0xffff, 4);
  base[6] = 0;
  let calling: Buffer;
  let called: Buffer;
  if (options.routing !== undefined) {
    const [c, d] = buildRoutingTsaps(options.localTsap, options.routing);
    calling = Buffer.concat([Buffer.from([COTP_PARAM_CALLING_TSAP, c.length]), c]);
    called = Buffer.concat([Buffer.from([COTP_PARAM_CALLED_TSAP, d.length]), d]);
  } else {
    calling = Buffer.from([COTP_PARAM_CALLING_TSAP, 2, (options.localTsap >> 8) & 0xff, options.localTsap & 0xff]);
    if (typeof options.remoteTsap === "number") {
      called = Buffer.from([COTP_PARAM_CALLED_TSAP, 2, (options.remoteTsap >> 8) & 0xff, options.remoteTsap & 0xff]);
    } else {
      called = Buffer.concat([Buffer.from([COTP_PARAM_CALLED_TSAP, options.remoteTsap.length]), options.remoteTsap]);
    }
  }
  const size = Buffer.from([COTP_PARAM_PDU_SIZE, 1, options.tpduSize]);
  const params = Buffer.concat([calling, called, size]);
  base[0] = 6 + params.length;
  return Buffer.concat([base, params]);
}

/** What a COTP connection confirm tells the client. */
export interface ConnectionConfirm {
  /** The peer's own reference (the CC's source reference). */
  dstRef: number;
  /** The negotiated TPDU size, when the CC carries a valid one. */
  tpduSize: number | undefined;
}

/** Parse a COTP connection confirm. */
export function parseCotpCc(data: Uint8Array): ConnectionConfirm {
  if (data.length < 7) throw new S7ConnectionError("Invalid COTP CC: too short");
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (buf[1] !== COTP_CC) throw new S7ConnectionError(`Expected COTP CC, got 0x${buf[1].toString(16)}`);
  const result: ConnectionConfirm = { dstRef: buf.readUInt16BE(4), tpduSize: undefined };
  let offset = 7;
  while (offset + 2 <= buf.length) {
    const code = buf[offset];
    const length = buf[offset + 1];
    if (offset + 2 + length > buf.length) break;
    const value = buf.subarray(offset + 2, offset + 2 + length);
    if (code === COTP_PARAM_PDU_SIZE) {
      if (length === 1) {
        if (value[0] >= 7 && value[0] <= 13) result.tpduSize = 1 << value[0];
      } else if (length === 2) {
        const raw = value.readUInt16BE(0);
        if (raw >= 128 && raw <= 8192) result.tpduSize = raw;
      }
    }
    offset += 2 + length;
  }
  return result;
}
