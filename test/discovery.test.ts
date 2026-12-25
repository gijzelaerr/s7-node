/** PN-DCP discovery over a fake raw link that answers like an S7 CPU. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { type RawLink, decodeFrame, discover, encodeFrame, identify } from "../src/discovery.js";
import { S7TimeoutError } from "../src/errors.js";

const MASTER = Buffer.from("020000000001", "hex");
const PLC = Buffer.from("001b1b112233", "hex");

function answering(): RawLink {
  const listeners = new Set<(frame: Buffer) => void>();
  return {
    mac: MASTER,
    async send(frame: Buffer) {
      const request = decodeFrame(frame);
      const reply = encodeFrame({
        dst: MASTER,
        src: PLC,
        frameId: 0xfeff,
        serviceId: 0x05,
        serviceType: 0x01,
        xid: request.xid,
        delay: 0,
        blocks: [
          { opt: 2, subopt: 2, value: Buffer.from("\x00\x00plc1", "latin1") },
          { opt: 1, subopt: 2, value: Buffer.from([0, 0, 192, 168, 0, 10, 255, 255, 255, 0, 192, 168, 0, 1]) },
          { opt: 2, subopt: 1, value: Buffer.from("\x00\x00S7-1500", "latin1") },
        ],
        padding: Buffer.alloc(0),
      });
      // Another master's answer first: ignored.
      const other = Buffer.from(reply);
      other[0] ^= 1;
      setImmediate(() => {
        for (const l of listeners) {
          l(other);
          l(reply);
        }
      });
    },
    onFrame(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

test("identify returns the answering device", async () => {
  const d = await identify(answering(), "00:1b:1b:11:22:33", 1000);
  assert.deepEqual(d, {
    name: "plc1",
    ip: "192.168.0.10",
    mac: "00:1b:1b:11:22:33",
    netmask: "255.255.255.0",
    gateway: "192.168.0.1",
    family: "S7-1500",
  });
});

test("discover collects the answers to its own request", async () => {
  const devices = await discover(answering(), 200);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].name, "plc1");
});

test("identify rejects with a timeout error when no device answers", async () => {
  const silent: RawLink = { mac: Buffer.alloc(6), send: async () => undefined, onFrame: () => () => undefined };
  await assert.rejects(identify(silent, "00:1b:1b:11:22:33", 20), S7TimeoutError);
});
