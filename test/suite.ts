/**
 * Client checks that run against any server holding the areas of {@link AREAS}: the Node server
 * (loopback.test.ts) and python-snap7's emulator (emulator.test.ts, through integration/run.py).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "../src/client.js";
import { S7ProtocolError } from "../src/errors.js";
import { Logo } from "../src/logo/logo.js";
import { Area, Block } from "../src/types.js";

/** DB1: bytes(range(256)) * 4; DB2: 64 KiB of zeros; DB3: 100 bytes; PE, PA, MK, TM, CT: 100 bytes each. */
export const AREAS = {
  db1: () => Buffer.from(Array.from({ length: 1024 }, (_, i) => i & 0xff)),
  db2: 65536,
  db3: 100,
  other: 100,
};

export function clientSuite(name: string, address: () => { host: string; port: number }): void {
  const connect = async (): Promise<Client> => {
    const { host, port } = address();
    return new Client().connect(host, 0, 1, port);
  };

  test(`${name}: connect and negotiate`, async () => {
    const c = await connect();
    try {
      assert.equal(c.getConnected(), true);
      assert.ok(c.getPduLength() >= 240);
    } finally {
      await c.disconnect();
    }
    assert.equal(c.getConnected(), false);
  });

  test(`${name}: DB reads and writes, split over PDUs`, async () => {
    const c = await connect();
    try {
      assert.deepEqual(await c.dbRead(1, 0, 1024), AREAS.db1());
      const big = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7) & 0xff));
      await c.dbWrite(2, 1000, big);
      assert.deepEqual(await c.dbRead(2, 1000, 5000), big);
      await c.dbWrite(2, 0, Buffer.from("cafe", "hex"));
      assert.equal((await c.dbRead(2, 0, 2)).toString("hex"), "cafe");
      await assert.rejects(c.dbRead(99, 0, 4));
      await assert.rejects(c.dbRead(3, 98, 10));
    } finally {
      await c.disconnect();
    }
  });

  test(`${name}: typed values and other areas`, async () => {
    const c = await connect();
    try {
      await c.dbWriteInt(3, 0, -1234);
      assert.equal(await c.dbReadInt(3, 0), -1234);
      await c.dbWriteReal(3, 4, 1.5);
      assert.equal(await c.dbReadReal(3, 4), 1.5);
      await c.dbWriteBool(3, 8, 3, true);
      assert.equal(await c.dbReadBool(3, 8, 3), true);
      assert.equal((await c.dbRead(3, 8, 1))[0], 0x08);
      await c.dbWriteString(3, 10, "hello", 20);
      assert.equal(await c.dbReadString(3, 10), "hello");
      await c.mbWrite(0, 4, Buffer.from([1, 2, 3, 4]));
      assert.deepEqual(await c.mbRead(0, 4), Buffer.from([1, 2, 3, 4]));
      await c.abWrite(10, Buffer.from([9]));
      assert.deepEqual(await c.abRead(10, 1), Buffer.from([9]));
      assert.equal((await c.ebRead(0, 4)).length, 4);
      assert.equal((await c.ctRead(0, 3)).length, 6);
      assert.equal((await c.tmRead(0, 3)).length, 6);
    } finally {
      await c.disconnect();
    }
  });

  test(`${name}: tags and multi-variable reads and writes`, async () => {
    const c = await connect();
    try {
      await c.writeTag("DB3.DBW40:INT", 321);
      assert.equal(await c.readTag("DB3.DBW40:INT"), 321);
      assert.deepEqual(await c.readTags(["DB1.DBB5:BYTE", "DB1.DBW6:WORD"]), [5, 0x0607]);
      const [rc, items] = await c.readMultiVars([
        { area: Area.DB, dbNumber: 1, start: 0, size: 4 },
        { area: Area.DB, dbNumber: 1, start: 300, size: 3 },
        { area: Area.MK, start: 0, size: 2 },
      ]);
      assert.equal(rc, 0);
      assert.deepEqual(items[0], Buffer.from([0, 1, 2, 3]));
      assert.deepEqual(items[1], Buffer.from([44, 45, 46]));
      assert.equal(
        await c.writeMultiVars([
          { area: Area.DB, dbNumber: 3, start: 50, data: Buffer.from([1, 2, 3]) },
          { area: Area.DB, dbNumber: 3, start: 60, data: Buffer.from([4]) },
        ]),
        0,
      );
      assert.deepEqual(await c.dbRead(3, 50, 3), Buffer.from([1, 2, 3]));
      assert.deepEqual(await c.dbRead(3, 60, 1), Buffer.from([4]));
    } finally {
      await c.disconnect();
    }
  });

  test(`${name}: CPU control, state, clock, SZL and blocks`, async () => {
    const c = await connect();
    try {
      await c.plcStop();
      assert.equal(await c.getCpuState(), "S7CpuStatusStop");
      await c.plcHotStart();
      assert.equal(await c.getCpuState(), "S7CpuStatusRun");
      const clock = await c.getPlcDatetime();
      assert.ok(clock.year >= 2024);
      assert.ok((await c.getCpuInfo()).ModuleTypeName.length > 0);
      assert.ok((await c.getOrderCode()).OrderCode.length > 0);
      const ids = await c.readSzlList();
      assert.equal(ids.length, 14);
      assert.ok(Array.from({ length: 7 }, (_, i) => ids.readUInt16BE(2 * i)).includes(0x00a0));
      const diagnostic = await c.readDiagnosticBuffer();
      assert.equal(diagnostic.length, 1);
      assert.equal(diagnostic[0]!.event_id, 0x4302);
      // Like an S7-1200/1500, the emulator refuses SZL 0x0025 (process image partitions).
      await assert.rejects(c.readProcessImagePartitions(), S7ProtocolError);
      assert.ok(c.getConnected());
      const blocks = await c.listBlocks();
      assert.ok(blocks.DBCount >= 3);
      assert.deepEqual((await c.listBlocksOfType(Block.DB, 100)).slice(0, 3), [1, 2, 3]);
      const info = await c.getBlockInfo(Block.DB, 1);
      assert.equal(info.BlkNumber, 1);
    } finally {
      await c.disconnect();
    }
  });

  test(`${name}: upload and download a DB`, async () => {
    const c = await connect();
    try {
      const data = await c.upload(3);
      assert.equal(data.length, 100);
      // Snap7's block layout: 36-byte header, the MC7 code, a 56-byte footer.
      const [block, size] = await c.fullUpload(Block.DB, 1);
      assert.equal(size, block.length);
      assert.equal(block.length, 36 + 1024 + 56);
      assert.deepEqual(block.subarray(36, 36 + 1024), AREAS.db1());
      assert.deepEqual(await c.upload(1), AREAS.db1());
      // An uploaded block downloads back: only its MC7 code is stored.
      const after = await c.dbRead(2, 1024, 8);
      await c.download(block, 2);
      assert.deepEqual(await c.dbRead(2, 0, 1024), AREAS.db1());
      assert.deepEqual(await c.dbRead(2, 1024, 8), after);
      // Other bytes are stored as they are, and only into a registered DB that holds them.
      const raw = Buffer.from(Array.from({ length: 600 }, (_, i) => (i * 3) & 0xff));
      await c.download(raw, 2);
      assert.deepEqual(await c.dbRead(2, 0, 600), raw);
    } finally {
      await c.disconnect();
    }
  });

  test(`${name}: LOGO! VM addresses in DB 1`, async () => {
    const { host, port } = address();
    const logo = await new Logo().connect(host, 0x1000, 0x2000, port);
    try {
      assert.equal(await logo.read("V3"), 3);
      assert.equal(await logo.read("VW4"), 0x0405);
      assert.equal(await logo.read("V1.0"), 1);
      assert.equal(await logo.read("V1.1"), 0);
    } finally {
      await logo.disconnect();
    }
  });
}
