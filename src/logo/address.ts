/**
 * LOGO! 0BA7/0BA8 variable memory (VM) addresses, ported from python-snap7's snap7/logo.py. The VM is DB 1:
 * `V10.3` is bit 3 of byte 10, `V10` byte 10, `VW20` the signed 16-bit word at byte 20 and `VD30` the
 * signed 32-bit double word at byte 30.
 */

import { WordLen } from "../types.js";

/** What `parseAddress` returns: the start (`8 * byte + bit` for a bit) and the access width. */
export interface VmAddress {
  start: number;
  wordLen: WordLen.Bit | WordLen.Byte | WordLen.Word | WordLen.DWord;
}

/** Parse a VM address such as `V10`, `VW20`, `VD30` or `V10.3`. */
export function parseAddress(vmAddress: string): VmAddress {
  let m = /^V([0-9]{1,4})\.([0-7])$/.exec(vmAddress);
  if (m !== null) return { start: Number(m[1]) * 8 + Number(m[2]), wordLen: WordLen.Bit };
  m = /^V(W|D)?([0-9]+)$/.exec(vmAddress);
  if (m !== null) {
    const start = Number(m[2]);
    if (!Number.isSafeInteger(start)) throw new RangeError(`Unknown address format: '${vmAddress}'`);
    return { start, wordLen: m[1] === "W" ? WordLen.Word : m[1] === "D" ? WordLen.DWord : WordLen.Byte };
  }
  throw new RangeError(`Unknown address format: '${vmAddress}'`);
}

/** The address as text, without leading zeros. */
export function renderAddress(a: VmAddress): string {
  switch (a.wordLen) {
    case WordLen.Bit:
      return `V${Math.floor(a.start / 8)}.${a.start % 8}`;
    case WordLen.Word:
      return `VW${a.start}`;
    case WordLen.DWord:
      return `VD${a.start}`;
    default:
      return `V${a.start}`;
  }
}

/** The DB 1 range a read or write of the address covers: offset and size. A bit covers its byte. */
export function vmAccess(a: VmAddress): [number, number] {
  switch (a.wordLen) {
    case WordLen.Bit:
      return [Math.floor(a.start / 8), 1];
    case WordLen.Word:
      return [a.start, 2];
    case WordLen.DWord:
      return [a.start, 4];
    default:
      return [a.start, 1];
  }
}

/** The value `Logo.read` returns for the bytes of {@link vmAccess}. */
export function decodeVm(a: VmAddress, data: Uint8Array): number {
  const [, size] = vmAccess(a);
  if (data.length < size) throw new RangeError(`need ${size} bytes, got ${data.length}`);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  switch (a.wordLen) {
    case WordLen.Bit:
      return (data[0] >> (a.start % 8)) & 1;
    case WordLen.Word:
      return view.getInt16(0, false);
    case WordLen.DWord:
      return view.getInt32(0, false);
    default:
      return data[0];
  }
}

/**
 * The bytes `Logo.write` writes for VALUE. A bit write needs the byte it reads first (CURRENT) and sets
 * the bit when VALUE is positive, clearing it otherwise; the other widths refuse values out of range.
 */
export function encodeVm(a: VmAddress, value: number, current = 0): Buffer {
  const out = Buffer.alloc(vmAccess(a)[1]);
  switch (a.wordLen) {
    case WordLen.Bit: {
      const mask = 1 << (a.start % 8);
      out[0] = value > 0 ? current | mask : current & ~mask & 0xff;
      return out;
    }
    case WordLen.Word:
      checkRange(value, -32768, 32767);
      out.writeInt16BE(value);
      return out;
    case WordLen.DWord:
      checkRange(value, -2147483648, 2147483647);
      out.writeInt32BE(value);
      return out;
    default:
      checkRange(value, 0, 255);
      out[0] = value;
      return out;
  }
}

function checkRange(value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new RangeError(`value ${value} out of range ${min}..${max}`);
}
