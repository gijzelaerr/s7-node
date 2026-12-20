/**
 * Multi-variable read optimizer, ported from python-snap7's snap7/optimizer.py: items are sorted, merged
 * into contiguous blocks when they share a byte-addressed area and lie close together, oversized blocks
 * are split at item boundaries, and blocks are packed greedily into packets that fit the negotiated PDU.
 * Each item's bytes are then cut out of its block's reply.
 */

/** Most address specifications a CPU accepts in one read request (native Snap7's MaxVars). */
export const MAX_ITEMS_PER_PDU = 20;

/** Areas merged as byte ranges: PE, PA, MK, DB. Counters and timers are addressed by element. */
const MERGEABLE_AREAS = new Set([0x81, 0x82, 0x83, 0x84]);

/** A single read request. */
export interface ReadItem {
  area: number;
  dbNumber: number;
  byteOffset: number;
  bitOffset: number;
  byteLength: number;
  /** Position in the caller's list, so results come back in order. */
  index: number;
}

/** A contiguous block read with one address specification. */
export interface ReadBlock {
  area: number;
  dbNumber: number;
  startOffset: number;
  byteLength: number;
  items: ReadItem[];
  buffer?: Uint8Array;
}

/** Blocks that fit in one S7 PDU exchange. */
export interface ReadPacket {
  blocks: ReadBlock[];
}

/** Sort by area, DB, offset, bit, then longer first (a stable sort). */
export function sortItems(items: ReadItem[]): ReadItem[] {
  return [...items].sort(
    (a, b) =>
      a.area - b.area ||
      a.dbNumber - b.dbNumber ||
      a.byteOffset - b.byteOffset ||
      a.bitOffset - b.bitOffset ||
      b.byteLength - a.byteLength,
  );
}

/** Merge sorted items into blocks when the gap is at most MAX_GAP and the block at most MAX_BLOCK_SIZE bytes. */
export function mergeItems(sortedItems: ReadItem[], maxGap = 5, maxBlockSize = 462): ReadBlock[] {
  if (sortedItems.length === 0) return [];
  const blocks: ReadBlock[] = [];
  const first = sortedItems[0];
  let block: ReadBlock = {
    area: first.area,
    dbNumber: first.dbNumber,
    startOffset: first.byteOffset,
    byteLength: first.byteLength,
    items: [first],
  };
  for (const item of sortedItems.slice(1)) {
    const blockEnd = block.startOffset + block.byteLength;
    const itemEnd = item.byteOffset + item.byteLength;
    const sameRegion = item.area === block.area && item.dbNumber === block.dbNumber;
    const gap = item.byteOffset - blockEnd;
    const newLength = Math.max(blockEnd, itemEnd) - block.startOffset;
    if (sameRegion && MERGEABLE_AREAS.has(block.area) && gap <= maxGap && newLength <= maxBlockSize) {
      block.byteLength = newLength;
      block.items.push(item);
    } else {
      blocks.push(block);
      block = {
        area: item.area,
        dbNumber: item.dbNumber,
        startOffset: item.byteOffset,
        byteLength: item.byteLength,
        items: [item],
      };
    }
  }
  blocks.push(block);
  return blocks;
}

const ceilEven = (n: number): number => n + (n % 2);

/** Split a block longer than MAX_BLOCK_SIZE at item boundaries, never tearing an item. */
export function splitBlock(block: ReadBlock, maxBlockSize: number): ReadBlock[] {
  if (block.byteLength <= maxBlockSize) return [block];
  if (block.items.length === 0) return [];
  const out: ReadBlock[] = [];
  let items: ReadItem[] = [];
  let start = block.items[0].byteOffset;
  let end = start;
  for (const item of block.items) {
    const itemEnd = item.byteOffset + item.byteLength;
    const newEnd = Math.max(end, itemEnd);
    if (items.length > 0 && newEnd - start > maxBlockSize) {
      out.push({ area: block.area, dbNumber: block.dbNumber, startOffset: start, byteLength: end - start, items });
      items = [item];
      start = item.byteOffset;
      end = itemEnd;
    } else {
      items.push(item);
      end = newEnd;
    }
  }
  if (items.length > 0)
    out.push({ area: block.area, dbNumber: block.dbNumber, startOffset: start, byteLength: end - start, items });
  return out;
}

/**
 * Pack blocks greedily into packets whose request (14 + 12 per block) and reply (14 + 4 + even length per
 * block) fit PDU_SIZE, with at most MAX_ITEMS blocks each. Oversized blocks are split first.
 */
export function packetize(blocks: ReadBlock[], pduSize: number, maxItems = MAX_ITEMS_PER_PDU): ReadPacket[] {
  if (maxItems < 1) throw new RangeError(`max_items must be at least 1, got ${maxItems}`);
  const maxSingle = Math.max(pduSize - 18, 0);
  const all = blocks.flatMap((b) => splitBlock(b, maxSingle));
  const packets: ReadPacket[] = [];
  let current: ReadBlock[] = [];
  let req = 14;
  let reply = 14;
  for (const block of all) {
    const replyCost = 4 + ceilEven(block.byteLength);
    const fits = req + 12 <= pduSize && reply + replyCost <= pduSize && current.length < maxItems;
    if (current.length > 0 && !fits) {
      packets.push({ blocks: current });
      current = [];
      req = 14;
      reply = 14;
    }
    current.push(block);
    req += 12;
    reply += replyCost;
  }
  if (current.length > 0) packets.push({ blocks: current });
  return packets;
}

/** The whole plan for a list of items, as `_read_multi_vars_optimized` builds it. */
export function planReads(
  items: ReadItem[],
  pduSize: number,
  options: { maxGap?: number; maxBlockSize?: number; maxItems?: number } = {},
): ReadPacket[] {
  return packetize(
    mergeItems(sortItems(items), options.maxGap ?? 5, options.maxBlockSize ?? 462),
    pduSize,
    options.maxItems ?? MAX_ITEMS_PER_PDU,
  );
}

/** Each item's bytes, cut out of its block's buffer, indexed by `ReadItem.index`. */
export function extractResults(packets: ReadPacket[], originalCount: number): Buffer[] {
  const results: Buffer[] = Array.from({ length: originalCount }, () => Buffer.alloc(0));
  for (const packet of packets) {
    for (const block of packet.blocks) {
      const buf = block.buffer ?? new Uint8Array(0);
      for (const item of block.items) {
        const local = item.byteOffset - block.startOffset;
        results[item.index] = Buffer.from(buf.subarray(local, local + item.byteLength));
      }
    }
  }
  return results;
}
