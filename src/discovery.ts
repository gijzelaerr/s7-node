/**
 * PROFINET DCP Identify (network discovery of Siemens PLCs), as python-snap7's snap7/discovery.py does it
 * through pnio-dcp: an Identify-All request to the multicast address 01:0e:cf:00:00:00 (or an Identify
 * of one MAC address), and a {@link Device} from each answer.
 *
 * Node.js has no raw Ethernet sockets, so {@link discover} and {@link identify} take a {@link RawLink}
 * that sends and receives whole Ethernet frames (for example a pcap binding).
 */

import { randomInt } from "node:crypto";
import { S7TimeoutError } from "./errors.js";

/** One DCP block: option, suboption and value. */
export interface Tlv {
  opt: number;
  subopt: number;
  value: Buffer;
}

/** A DCP frame on Ethernet. */
export interface DcpFrame {
  dst: Buffer;
  src: Buffer;
  frameId: number;
  serviceId: number;
  serviceType: number;
  xid: number;
  delay: number;
  blocks: Tlv[];
  /** Ethernet padding after the DCP data. */
  padding: Buffer;
}

/** A discovered PROFINET device. */
export interface Device {
  name: string;
  ip: string;
  mac: string;
  netmask: string;
  gateway: string;
  family: string;
}

/** The raw fields of a Device, as the bytes they were read from. */
export interface RawDevice {
  name: Buffer;
  ip: Buffer;
  mac: Buffer;
  netmask: Buffer;
  gateway: Buffer;
  family: Buffer;
}

export const IDENTIFY_MULTICAST = Buffer.from([0x01, 0x0e, 0xcf, 0x00, 0x00, 0x00]);
export const ETHERTYPE_PROFINET = 0x8892;

const be16 = (n: number): Buffer => Buffer.from([(n >> 8) & 0xff, n & 0xff]);

function tlvBytes(t: Tlv): Buffer {
  return Buffer.concat([
    Buffer.from([t.opt, t.subopt]),
    be16(t.value.length),
    t.value,
    t.value.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0),
  ]);
}

/** The bytes of a DCP frame. */
export function encodeFrame(f: DcpFrame): Buffer {
  const data = Buffer.concat(f.blocks.map(tlvBytes));
  const xid = Buffer.alloc(4);
  xid.writeUInt32BE(f.xid >>> 0);
  return Buffer.concat([
    f.dst,
    f.src,
    be16(ETHERTYPE_PROFINET),
    be16(f.frameId),
    Buffer.from([f.serviceId, f.serviceType]),
    xid,
    be16(f.delay),
    be16(data.length),
    data,
    f.padding,
  ]);
}

/** The strict reading of a DCP frame: every length must match and pad bytes must be zero. */
export function decodeFrame(b: Uint8Array): DcpFrame {
  if (b.length < 26) throw new RangeError("truncated DCP frame");
  if (b[12] !== 0x88 || b[13] !== 0x92) throw new RangeError("not a PROFINET frame");
  const view = Buffer.from(b);
  const length = view.readUInt16BE(24);
  if (b.length - 26 < length) throw new RangeError("DCP data longer than the frame");
  const data = view.subarray(26, 26 + length);
  const blocks: Tlv[] = [];
  let at = 0;
  while (at < data.length) {
    if (data.length - at < 4) throw new RangeError("truncated DCP block header");
    const n = data.readUInt16BE(at + 2);
    if (data.length - at - 4 < n) throw new RangeError("DCP block longer than the data");
    blocks.push({ opt: data[at], subopt: data[at + 1], value: Buffer.from(data.subarray(at + 4, at + 4 + n)) });
    at += 4 + n;
    if (n % 2 === 1) {
      if (at >= data.length) throw new RangeError("DCP block padding missing");
      if (data[at] !== 0) throw new RangeError("DCP block padding is not zero");
      at += 1;
    }
  }
  return {
    dst: Buffer.from(view.subarray(0, 6)),
    src: Buffer.from(view.subarray(6, 12)),
    frameId: view.readUInt16BE(14),
    serviceId: view[16],
    serviceType: view[17],
    xid: view.readUInt32BE(18),
    delay: view.readUInt16BE(22),
    blocks,
    padding: Buffer.from(view.subarray(26 + length)),
  };
}

/** The Identify request pnio-dcp sends to DST (the multicast address for Identify-All). */
export function encodeIdentifyRequest(dst: Uint8Array, src: Uint8Array, xid: number): Buffer {
  if (dst.length !== 6 || src.length !== 6) throw new RangeError("MAC addresses are 6 bytes");
  if (!Number.isInteger(xid) || xid < 0 || xid >= 2 ** 32)
    throw new RangeError("xid must be a 32-bit unsigned integer");
  return encodeFrame({
    dst: Buffer.from(dst),
    src: Buffer.from(src),
    frameId: 0xfefe,
    serviceId: 0x05,
    serviceType: 0x00,
    xid,
    delay: 0x80,
    blocks: [{ opt: 0xff, subopt: 0xff, value: Buffer.alloc(0) }],
    padding: Buffer.alloc(0),
  });
}

/** Read an Identify response strictly. */
export function decodeIdentifyResponse(b: Uint8Array): DcpFrame {
  const f = decodeFrame(b);
  if (
    f.frameId !== 0xfeff ||
    f.serviceId !== 0x05 ||
    f.serviceType !== 0x01 ||
    f.delay !== 0 ||
    f.blocks.some((t) => t.value.length < 2)
  ) {
    throw new RangeError("not a DCP Identify response");
  }
  return f;
}

/** An Identify response to this master's request (MAC and xid), or undefined for a frame meant for someone else. */
export function responseFor(mac: Uint8Array, xid: number, b: Uint8Array): DcpFrame | undefined {
  const f = decodeIdentifyResponse(b);
  return Buffer.compare(f.dst, Buffer.from(mac)) === 0 && f.xid === xid ? f : undefined;
}

function stripZeros(b: Buffer): Buffer {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return b.subarray(0, end);
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function utf8Field(b: Buffer, what: string): Buffer {
  const v = stripZeros(b);
  try {
    UTF8.decode(v);
  } catch {
    throw new RangeError(`${what} is not UTF-8`);
  }
  return Buffer.from(v);
}

/** The device fields of an Identify response, as bytes; a later block replaces an earlier one. */
export function rawDeviceOf(f: DcpFrame): RawDevice {
  const d: RawDevice = {
    name: Buffer.alloc(0),
    ip: Buffer.alloc(0),
    mac: f.src,
    netmask: Buffer.alloc(0),
    gateway: Buffer.alloc(0),
    family: Buffer.alloc(0),
  };
  for (const t of f.blocks) {
    const v = t.value.subarray(2);
    if (t.opt === 2 && t.subopt === 2) d.name = utf8Field(v, "name of station");
    else if (t.opt === 1 && t.subopt === 2) {
      if (v.length !== 12) throw new RangeError("IP block is not 12 bytes");
      d.ip = Buffer.from(v.subarray(0, 4));
      d.netmask = Buffer.from(v.subarray(4, 8));
      d.gateway = Buffer.from(v.subarray(8, 12));
    } else if (t.opt === 2 && t.subopt === 1) d.family = utf8Field(v, "device family");
  }
  return d;
}

const ipText = (b: Buffer): string => (b.length === 4 ? Array.from(b).join(".") : "");

/** The MAC address as python-snap7 shows it: lower-case hex pairs joined by ':'. */
export function macText(mac: Uint8Array): string {
  return Array.from(mac, (x) => x.toString(16).padStart(2, "0")).join(":");
}

/** Parse `00:1b:1b:12:34:56` (or with `-`). */
export function parseMac(text: string): Buffer {
  const parts = text.split(/[:-]/);
  if (parts.length !== 6 || parts.some((p) => !/^[0-9a-fA-F]{2}$/.test(p)))
    throw new RangeError(`invalid MAC address '${text}'`);
  return Buffer.from(parts.map((p) => Number.parseInt(p, 16)));
}

/** The {@link Device} of an Identify response. */
export function deviceOf(f: DcpFrame): Device {
  const d = rawDeviceOf(f);
  return {
    name: d.name.toString("utf8"),
    ip: ipText(d.ip),
    mac: macText(d.mac),
    netmask: ipText(d.netmask),
    gateway: ipText(d.gateway),
    family: d.family.toString("utf8"),
  };
}

/** A raw Ethernet link: send a frame, and receive frames until the signal aborts. */
export interface RawLink {
  /** The local interface's MAC address. */
  readonly mac: Uint8Array;
  send(frame: Buffer): Promise<void>;
  /** Called with every received Ethernet frame until the returned function is called. */
  onFrame(listener: (frame: Buffer) => void): () => void;
}

/** Send an Identify request to DST and collect the answers for TIMEOUT milliseconds. */
async function identifyFrames(
  link: RawLink,
  dst: Uint8Array,
  timeoutMs: number,
  stopAfterFirst: boolean,
): Promise<Device[]> {
  const xid = randomInt(0, 2 ** 32);
  const devices: Device[] = [];
  return new Promise<Device[]>((resolve, reject) => {
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      stop();
      resolve(devices);
    };
    const stop = link.onFrame((frame) => {
      try {
        const f = responseFor(link.mac, xid, frame);
        if (f === undefined) return;
        devices.push(deviceOf(f));
        if (stopAfterFirst) finish();
      } catch {
        // A frame that cannot be parsed drops that frame only.
      }
    });
    timer = setTimeout(finish, timeoutMs);
    link.send(encodeIdentifyRequest(dst, link.mac, xid)).catch((e: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop();
      reject(e instanceof Error ? e : new Error(String(e)));
    });
  });
}

/** Discover PROFINET devices with DCP Identify-All, listening for TIMEOUT milliseconds. */
export async function discover(link: RawLink, timeout = 5000): Promise<Device[]> {
  return identifyFrames(link, IDENTIFY_MULTICAST, timeout, false);
}

/** Identify one device by its MAC address. Throws S7TimeoutError when it does not answer within TIMEOUT milliseconds. */
export async function identify(link: RawLink, mac: string, timeout = 5000): Promise<Device> {
  const devices = await identifyFrames(link, parseMac(mac), timeout, true);
  if (devices.length === 0) throw new S7TimeoutError(`No response from device ${mac}`);
  return devices[0];
}
