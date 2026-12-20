/** The client, LOGO!, Partner and PPI against the Node server and each other, on localhost. */

import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { after, before, test } from "node:test";
import { Client } from "../src/client.js";
import { Partner } from "../src/partner/partner.js";
import { PPIClient, PPITransport } from "../src/ppi/client.js";
import { PPIArea, SC, decodeFrame, encodeSd2 } from "../src/ppi/frames.js";
import { clockOf, handlePdu, type ServerState } from "../src/server/core.js";
import { EVC_CLIENT_ADDED, EVC_DATA_READ, EVC_DATA_WRITE, Server } from "../src/server/server.js";
import { SrvArea } from "../src/types.js";
import { AREAS, clientSuite } from "./suite.js";

const server = new Server();
const db1 = AREAS.db1();

before(async () => {
  server.registerArea(SrvArea.DB, 1, db1);
  server.registerArea(SrvArea.DB, 2, Buffer.alloc(AREAS.db2));
  server.registerArea(SrvArea.DB, 3, Buffer.alloc(AREAS.db3));
  for (const area of [SrvArea.PE, SrvArea.PA, SrvArea.MK, SrvArea.TM, SrvArea.CT])
    server.registerArea(area, 0, Buffer.alloc(AREAS.other));
  await server.start(0);
});

after(async () => {
  await server.stop();
});

clientSuite("node server", () => ({ host: "127.0.0.1", port: server.port }));

test("server: shared buffers, read-only areas, events and status", async () => {
  const ro = Buffer.from([1, 2, 3, 4]);
  server.registerArea(SrvArea.DB, 10, ro, { readOnly: true });
  server.clearEvents();
  const c = await new Client().connect("127.0.0.1", 0, 1, server.port);
  try {
    assert.equal(server.getStatus()[2], 1);
    assert.deepEqual(await c.dbRead(10, 0, 4), ro);
    await assert.rejects(c.dbWrite(10, 0, Buffer.from([9])));
    ro[0] = 42;
    assert.equal((await c.dbRead(10, 0, 1))[0], 42);
    await c.dbWrite(3, 90, Buffer.from([7, 7]));
  } finally {
    await c.disconnect();
    server.unregisterArea(SrvArea.DB, 10);
  }
  const codes: number[] = [];
  for (let e = server.pickEvent(); e !== false; e = server.pickEvent()) codes.push(e.EvtCode);
  assert.ok(codes.includes(EVC_CLIENT_ADDED));
  assert.ok(codes.includes(EVC_DATA_READ));
  assert.ok(codes.includes(EVC_DATA_WRITE));
  assert.deepEqual(server.getStatus().slice(0, 2), ["Running", "Run"]);
});

test("partner: BSEND fragments, USEND blocks and asynchronous receive", async () => {
  const passive = new Partner(false);
  passive.port = 0;
  await passive.startTo("127.0.0.1", "", 0x0102, 0x0101);
  const active = new Partner(true);
  active.port = passive.port;
  await active.startTo("127.0.0.1", "127.0.0.1", 0x0101, 0x0102);
  try {
    assert.equal(await passive.waitConnected(5), true);
    const block = Buffer.from(Array.from({ length: 3000 }, (_, i) => i & 0xff));
    active.rId = 7;
    active.setSendData(block);
    const [sent, received] = await Promise.all([active.bSend(), passive.bRecv()]);
    assert.equal(sent, 0);
    assert.equal(received, 0);
    assert.deepEqual(passive.getRecvData(), block);
    assert.equal(passive.getRecvRId(), 7);
    passive.setUSendData(Buffer.from("abc"), Buffer.from("de"));
    assert.equal(await passive.uSend(2), 0);
    assert.equal(await active.bRecv(), 0);
    assert.deepEqual(active.getURecvData(), [Buffer.from("abc"), Buffer.from("de"), undefined, undefined, 2]);
    assert.equal(passive.asBRecv(), 0);
    active.setSendData(Buffer.from("hello"));
    assert.equal(active.asBSend(), 0);
    assert.equal(await active.waitAsBSendCompletion(5000), 0);
    assert.equal(await passive.waitAsBRecvCompletion(5000), 0);
    assert.equal(passive.checkAsBRecvCompletion(), 0);
    assert.equal(passive.getRecvData()?.toString(), "hello");
    assert.equal(await passive.bRecv(0.1), 1);
  } finally {
    await active.stop();
    await passive.stop();
  }
});

/** An S7-200 on a serial line: acknowledges each request, answers the next poll with the server core's reply. */
class FakeStation extends Duplex {
  private input = Buffer.alloc(0);
  private reply: Buffer | undefined;
  readonly state: ServerState = { cpu: 8, mem: [{ code: 0x84, index: 1, data: Buffer.alloc(64), readOnly: false }] };

  override _read(): void {}

  override _write(chunk: Buffer, _enc: BufferEncoding, done: () => void): void {
    this.input = Buffer.concat([this.input, chunk]);
    for (;;) {
      const t = this.input[0];
      const size = t === 0x10 ? 6 : t === 0x68 && this.input.length >= 2 ? this.input[1] + 6 : 0;
      if (size === 0 || this.input.length < size) break;
      const frame = decodeFrame(this.input.subarray(0, size));
      this.input = this.input.subarray(size);
      if (frame.kind === "sd2") {
        this.reply = handlePdu(clockOf(new Date()), this.state, frame.payload);
        this.push(Buffer.from([SC]));
      } else if (frame.kind === "sd1" && this.reply !== undefined) {
        this.push(encodeSd2(frame.source, frame.destination, 0x08, this.reply));
        this.reply = undefined;
      }
    }
    done();
  }
}

test("ppi: setup, V memory writes and reads through a serial station", async () => {
  const station = new FakeStation();
  const client = await new PPIClient(new PPITransport(station, { timeout: 0.5 })).connect();
  assert.equal(client.pduLength, 240);
  await client.vWrite(4, Buffer.from([1, 2, 3]));
  assert.deepEqual(await client.vRead(3, 5), Buffer.from([0, 1, 2, 3, 0]));
  assert.deepEqual(station.state.mem[0].data.subarray(4, 7), Buffer.from([1, 2, 3]));
  await assert.rejects(client.readArea(PPIArea.V, 0, 300));
  await client.disconnect();
});
