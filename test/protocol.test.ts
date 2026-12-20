/**
 * The request bytes S7Protocol builds equal python-snap7's (test/data/requests.txt, recorded by
 * integration/request_vectors.py at SNAP7_PIN; CI checks the file is current).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { S7Area, S7WordLen } from "../src/datatypes.js";
import { S7Protocol } from "../src/protocol.js";

const vectors = new Map(
  readFileSync(new URL("../../test/data/requests.txt", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split(" ") as [string, string]),
);

const p = (): S7Protocol => new S7Protocol();
const block = Buffer.concat([Buffer.from(Array.from({ length: 36 }, (_, i) => i)), Buffer.alloc(20, 7)]);

const built: Record<string, () => Buffer> = {
  read_db: () => p().buildReadRequest(S7Area.DB, 7, 100, S7WordLen.BYTE, 16),
  read_mk_bit: () => p().buildReadRequest(S7Area.MK, 0, 13, S7WordLen.BIT, 1),
  read_ct: () => p().buildReadRequest(S7Area.CT, 0, 5, S7WordLen.COUNTER, 3),
  read_tm: () => p().buildReadRequest(S7Area.TM, 0, 9, S7WordLen.TIMER, 2),
  multi_read: () =>
    p().buildMultiReadRequest([
      [0x84, 1, 0, 4],
      [0x83, 0, 10, 2],
      [0x81, 0, 3, 1],
    ]),
  write_db: () => p().buildWriteRequest(S7Area.DB, 3, 4, S7WordLen.BYTE, Buffer.from([1, 2, 3])),
  write_bit: () => p().buildWriteRequest(S7Area.MK, 0, 17, S7WordLen.BIT, Buffer.from([1])),
  write_ct: () => p().buildWriteRequest(S7Area.CT, 0, 2, S7WordLen.COUNTER, Buffer.from([0, 0x12, 0, 0x34])),
  setup: () => p().buildSetupCommunicationRequest(1, 1, 480),
  stop: () => p().buildPlcControlRequest("stop"),
  hot_start: () => p().buildPlcControlRequest("hot_start"),
  cold_start: () => p().buildPlcControlRequest("cold_start"),
  compress: () => p().buildCompressRequest(),
  copy_ram_to_rom: () => p().buildCopyRamToRomRequest(),
  start_upload: () => p().buildStartUploadRequest(0x41, 12),
  upload: () => p().buildUploadRequest(7),
  end_upload: () => p().buildEndUploadRequest(7),
  download: () => p().buildDownloadRequest(0x41, 3, block),
  download_fragment: () => S7Protocol.buildDownloadFragmentResponse(5, false, Buffer.from([0xaa, 0xbb])),
  download_fragment_last: () => S7Protocol.buildDownloadFragmentResponse(5, true, Buffer.from([0xcc])),
  download_ended: () => S7Protocol.buildDownloadEndedResponse(5),
  delete: () => p().buildDeleteBlockRequest(0x41, 42),
  list_blocks: () => p().buildListBlocksRequest(),
  list_blocks_of_type: () => p().buildListBlocksOfTypeRequest(0x41),
  block_info: () => p().buildGetBlockInfoRequest(0x45, 1234),
  read_szl: () => p().buildReadSzlRequest(0x0424, 0),
  szl_followup: () => p().buildUserdataFollowupRequest(4, 1, 9),
  get_clock: () => p().buildGetClockRequest(),
  set_clock: () =>
    p().buildSetClockRequest({ year: 2024, month: 2, day: 29, hour: 13, minute: 14, second: 15, millisecond: 160 }),
  set_password: () => p().buildSetSessionPasswordRequest(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])),
  clear_password: () => p().buildClearSessionPasswordRequest(),
};

test("every recorded python-snap7 request has a builder here", () => {
  assert.deepEqual([...vectors.keys()].sort(), Object.keys(built).sort());
});

for (const [name, build] of Object.entries(built)) {
  test(`request ${name} matches python-snap7`, () => {
    assert.equal(build().toString("hex"), vectors.get(name));
  });
}
