/**
 * What native Snap7 offers beyond python-snap7's API: offline block info, and the server's events,
 * masks, area locks and read/write callback. (The client is asynchronous already.)
 */

import assert from "node:assert/strict";
import * as net from "node:net";
import { test } from "node:test";
import { Client, pgBlockInfo } from "../src/client.js";
import { S7ProtocolError } from "../src/errors.js";
import {
  EVC_CLIENT_DISCONNECTED,
  EVC_CLIENT_NO_ROOM,
  EVC_DATA_READ,
  EVC_DATA_WRITE,
  EVC_LISTENER_CANNOT_START,
  EVC_SERVER_STARTED,
  EVC_SERVER_STOPPED,
  MASK_EVENT,
  MASK_LOG,
  Server,
} from "../src/server/server.js";
import { Area, Block, Parameter, SrvArea, type SrvEvent } from "../src/types.js";

function pgBlock(mc7: number): Buffer {
  const n = 36 + mc7 + 56;
  const b = Buffer.alloc(n);
  Buffer.from([0x70, 0x70, 0x01, 0x01, 0x05, 0x0a, 0x00, 0x07]).copy(b, 0);
  b.writeUInt32BE(n, 8);
  Buffer.from([1, 2, 3, 4, 0x22, 0x2d]).copy(b, 16);
  b[26] = 0x22;
  b[27] = 0x2e;
  b[29] = 20;
  b[33] = 8;
  b[35] = mc7;
  const f = n - 56;
  b.write("AUTHOR  ", f + 20, "latin1");
  b.write("FAM", f + 28, "latin1");
  b.write("MYDB    ", f + 36, "latin1");
  return b;
}

test("pg block info has Snap7's layout", () => {
  const b = pgBlock(4);
  const info = pgBlockInfo(b);
  assert.deepEqual(
    [info.BlkType, info.SubBlkType, info.BlkNumber, info.BlkLang, info.BlkFlags, info.MC7Size, info.LoadSize],
    [0x0a, 0x0a, 7, 5, 1, 4, 96],
  );
  assert.deepEqual([info.LocalData, info.SBBLength, info.CheckSum, info.Version], [8, 20, 0, 0]);
  assert.deepEqual(info.CodeDate, Buffer.from([1, 2, 3, 4, 0x22, 0x2d]));
  assert.deepEqual(info.IntfDate, Buffer.from([0, 0, 0, 0, 0x22, 0x2e]));
  assert.equal(info.Author.toString("latin1"), "AUTHOR  ");
  assert.deepEqual(info.Family, Buffer.from("FAM\0\0\0\0\0", "latin1"));
  assert.equal(info.Header.toString("latin1"), "MYDB    ");
  assert.deepEqual(new Client().getPgBlockInfo(b), info);
  const codeIntoFooter = Buffer.from(b);
  codeIntoFooter[35] = 40;
  for (const bad of [b.subarray(0, 35), Buffer.concat([b, Buffer.from([0])]), codeIntoFooter]) {
    assert.throws(() => pgBlockInfo(bad), S7ProtocolError);
  }
});

const has = (events: SrvEvent[], code: number): boolean => events.some((e) => e.EvtCode === code);
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

test("server events, masks, read/write callback and client limit", async () => {
  const srv = new Server();
  let events: SrvEvent[] = [];
  let reads = 0;
  srv.setEventsCallback((e) => events.push(e));
  srv.setReadEventsCallback(() => reads++);
  srv.registerArea(SrvArea.DB, 1, Buffer.alloc(64));
  srv.registerArea(SrvArea.MK, 0, Buffer.alloc(16));
  await srv.start(0);
  assert.ok(has(events, EVC_SERVER_STARTED));
  const c = await new Client().connect("127.0.0.1", 0, 2, srv.port);
  events = [];

  await c.dbWrite(1, 10, Buffer.from([9, 8, 7, 6]));
  await c.mbRead(2, 3);
  assert.equal(events.length, 2);
  assert.equal(reads, 1);
  const [w, r] = events;
  assert.deepEqual(
    [w.EvtCode, w.EvtParam1, w.EvtParam2, w.EvtParam3, w.EvtParam4, w.EvtSender],
    [EVC_DATA_WRITE, SrvArea.DB, 1, 10, 4, 0x7f000001],
  );
  assert.deepEqual([r.EvtCode, r.EvtParam1, r.EvtParam3, r.EvtParam4], [EVC_DATA_READ, SrvArea.MK, 2, 3]);
  assert.equal(srv.eventText(r), "Read operation completed");
  await assert.rejects(c.dbRead(99, 0, 1));
  assert.equal(events.length, 2, "a refused item makes no event");

  // a multi-item read makes one event per item
  events = [];
  await c.readMultiVars([
    { area: Area.DB, dbNumber: 1, start: 0, size: 2 },
    { area: Area.MK, start: 0, size: 2 },
  ]);
  assert.equal(events.length, 2);

  // the queue keeps what passes the log mask, the callback what passes the event mask
  srv.clearEvents();
  events = [];
  srv.setMask(MASK_LOG, EVC_DATA_WRITE);
  srv.setMask(MASK_EVENT, EVC_DATA_READ);
  assert.throws(() => srv.setMask(5, 0), RangeError);
  await c.dbWrite(1, 0, Buffer.from([1]));
  await c.dbRead(1, 0, 1);
  assert.deepEqual(
    events.map((e) => e.EvtCode),
    [EVC_DATA_READ],
  );
  const picked = srv.pickEvent();
  assert.ok(picked !== false && picked.EvtCode === EVC_DATA_WRITE);
  assert.equal(srv.pickEvent(), false);
  assert.equal(srv.getMask(MASK_LOG), EVC_DATA_WRITE);
  srv.setMask(MASK_LOG, 0xffffffff);
  srv.setMask(MASK_EVENT, 0xffffffff);

  // the rw callback serves areas that are not registered
  let written: Buffer | undefined;
  srv.setRwAreaCallback((_sender, a, data) => {
    if (a.area !== 0x84 || a.index !== 9) return false;
    if (a.write) written = Buffer.from(data);
    else for (let i = 0; i < data.length; i++) data[i] = a.start + i;
    return true;
  });
  assert.deepEqual(await c.dbRead(9, 100, 3), Buffer.from([100, 101, 102]));
  await c.dbWrite(9, 0, Buffer.from([5, 6]));
  assert.deepEqual(written, Buffer.from([5, 6]));
  await assert.rejects(c.dbRead(1, 0, 1));
  srv.setRwAreaCallback(undefined);
  assert.deepEqual(await c.dbRead(1, 10, 1), Buffer.from([9]));

  // a client beyond the limit is refused
  srv.setParam(Parameter.MaxClients, 1);
  const second = new Client();
  second.setParam(Parameter.RecvTimeout, 1000);
  await assert.rejects(second.connect("127.0.0.1", 0, 2, srv.port));
  assert.ok(has(events, EVC_CLIENT_NO_ROOM));
  await c.disconnect();
  await settle();
  await srv.stop();
  assert.ok(has(events, EVC_CLIENT_DISCONNECTED));
  assert.ok(has(events, EVC_SERVER_STOPPED));

  // a port in use cannot be listened on
  const busy = net.createServer();
  await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
  const other = new Server();
  other.host = "127.0.0.1";
  other.setEventsCallback((e) => events.push(e));
  const address = busy.address();
  await assert.rejects(other.start(typeof address === "object" && address !== null ? address.port : 0));
  assert.ok(has(events, EVC_LISTENER_CANNOT_START));
  await new Promise<void>((resolve) => busy.close(() => resolve()));
});

test("a locked area holds off requests to it, in order, and not to other areas", async () => {
  const srv = new Server();
  const db1 = Buffer.alloc(64);
  srv.registerArea(SrvArea.DB, 1, db1);
  srv.registerArea(SrvArea.DB, 2, Buffer.alloc(8));
  await srv.start(0);
  const c = await new Client().connect("127.0.0.1", 0, 2, srv.port);
  const other = await new Client().connect("127.0.0.1", 0, 2, srv.port);
  try {
    assert.throws(() => srv.lockArea(SrvArea.DB, 7));
    srv.lockArea(SrvArea.DB, 1);
    let done = false;
    const job = c.dbRead(1, 10, 4).then((b) => {
      done = true;
      return b;
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(done, false);
    assert.deepEqual(await other.dbRead(2, 0, 8), Buffer.alloc(8));
    db1.set([7, 7, 7, 7], 10);
    assert.equal(srv.unlockArea(SrvArea.DB, 1), 0);
    assert.equal(srv.unlockArea(SrvArea.DB, 1), 1);
    assert.deepEqual(await job, Buffer.from([7, 7, 7, 7]));
    assert.ok(c.getExecTime() >= 100, `exec time ${c.getExecTime()}`);
    const [block] = await c.fullUpload(Block.DB, 1);
    assert.equal(pgBlockInfo(block).MC7Size, 64);
  } finally {
    await c.disconnect();
    await other.disconnect();
    await srv.stop();
  }
});
