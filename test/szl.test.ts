/** SZL 0x0025 (assignment of process image partitions to OBs): record layout and header checks. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { S7ProtocolError } from "../src/errors.js";
import { processImagePartitions } from "../src/szl.js";

test("process image partitions follow the partial-list header", () => {
  // LENTHDR 4, N_DR 2; the reserved byte (aa) and the trailing ff are not read.
  assert.deepEqual(processImagePartitions(Buffer.from("00040002" + "00030100" + "030c3daa" + "ff", "hex")), [
    { partition: 0, usage: 3, ob: 1 },
    { partition: 3, usage: 0x0c, ob: 61 },
  ]);
  assert.deepEqual(processImagePartitions(Buffer.from("00040000", "hex")), []);
  for (const bad of ["", "000400", "000800010000000000000000", "0004000200000000", "00040001000000"]) {
    assert.throws(() => processImagePartitions(Buffer.from(bad, "hex")), S7ProtocolError, bad);
  }
});
