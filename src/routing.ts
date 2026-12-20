/**
 * S7 routing: the subnet ID and the target address travel inside the calling and called TSAPs of the COTP
 * connection request, which grow to 28 bytes each (libnodave's layout). Ported from python-snap7's
 * snap7/connection.py.
 *
 *   calling TSAP: 01, 00, 00, 02, 22 zero bytes, local TSAP
 *   called TSAP:  01, 06, address length, 02, subnet ID (first part, 0000, second part),
 *                 address padded with zeros to 16 bytes, target TSAP
 */

import { isIPv4 } from "node:net";

export const ROUTING_TSAP_LENGTH = 28;
export const ROUTING_ADDRESS_FIELD = 16;

/** The two halves of an S7 subnet ID given as `"0152-0013"` or as `0x01520013`. */
export function parseSubnetId(subnet: number | string): [number, number] {
  if (typeof subnet === "string") {
    const match = /^\s*([0-9A-Fa-f]{1,4})\s*-\s*([0-9A-Fa-f]{1,4})\s*$/.exec(subnet);
    if (match === null) throw new RangeError(`S7 subnet ID must look like '0152-0013', got '${subnet}'`);
    return [Number.parseInt(match[1], 16), Number.parseInt(match[2], 16)];
  }
  if (!Number.isInteger(subnet) || subnet < 0 || subnet > 0xffffffff) {
    throw new RangeError(`S7 subnet ID must fit in 32 bits, got 0x${subnet.toString(16)}`);
  }
  return [Math.floor(subnet / 0x10000), subnet & 0xffff];
}

/** The target's address on its subnet: an MPI/PROFIBUS address (0-127), an IPv4 address or raw bytes (1-16). */
export function routingAddress(address: number | string | Uint8Array): Buffer {
  if (typeof address === "number") {
    if (!Number.isInteger(address) || address < 0 || address > 127)
      throw new RangeError(`MPI/PROFIBUS address must be 0-127, got ${address}`);
    return Buffer.from([address]);
  }
  if (typeof address === "string") {
    if (!isIPv4(address)) throw new RangeError(`not an IPv4 address: '${address}'`);
    return Buffer.from(address.split(".").map((part) => Number.parseInt(part, 10)));
  }
  if (address.length < 1 || address.length > ROUTING_ADDRESS_FIELD) {
    throw new RangeError(`routing address must be 1-${ROUTING_ADDRESS_FIELD} bytes, got ${address.length}`);
  }
  return Buffer.from(address);
}

/** A routing target: subnet ID halves, address on that subnet and the target's TSAP. */
export interface RoutingTarget {
  subnetFirst: number;
  subnetSecond: number;
  address: Buffer;
  tsap: number;
}

function validTarget(t: RoutingTarget): boolean {
  return (
    t.subnetFirst >= 0 &&
    t.subnetFirst < 65536 &&
    t.subnetSecond >= 0 &&
    t.subnetSecond < 65536 &&
    t.address.length >= 1 &&
    t.address.length <= ROUTING_ADDRESS_FIELD &&
    t.tsap >= 0 &&
    t.tsap < 65536
  );
}

/** The calling and called TSAP values of a routed connection request. */
export function buildRoutingTsaps(localTsap: number, target: RoutingTarget): [Buffer, Buffer] {
  if (!validTarget(target)) throw new RangeError("invalid routing target");
  const calling = Buffer.alloc(ROUTING_TSAP_LENGTH);
  calling.set([1, 0, 0, 2]);
  calling.writeUInt16BE(localTsap & 0xffff, 26);
  const called = Buffer.alloc(ROUTING_TSAP_LENGTH);
  called.set([1, 6, target.address.length, 2]);
  called.writeUInt16BE(target.subnetFirst, 4);
  called.writeUInt16BE(target.subnetSecond, 8);
  target.address.copy(called, 10);
  called.writeUInt16BE(target.tsap, 26);
  return [calling, called];
}

/** Read a routed called TSAP back; the padding after the address must be zeros. */
export function decodeCalledTsap(bytes: Uint8Array): RoutingTarget | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length !== ROUTING_TSAP_LENGTH || b[0] !== 1 || b[1] !== 6 || b[3] !== 2 || b[6] !== 0 || b[7] !== 0)
    return undefined;
  const n = b[2];
  if (n < 1 || n > ROUTING_ADDRESS_FIELD) return undefined;
  for (let i = 10 + n; i < 26; i++) if (b[i] !== 0) return undefined;
  return {
    subnetFirst: b.readUInt16BE(4),
    subnetSecond: b.readUInt16BE(8),
    address: Buffer.from(b.subarray(10, 10 + n)),
    tsap: b.readUInt16BE(26),
  };
}
