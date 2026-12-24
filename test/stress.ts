/**
 * The stress client integration/stress.py runs: node dist/test/stress.js HOST PORT SECONDS SEED. It writes and
 * reads back data, reads several items at once and asks for CPU information until SECONDS have passed, connects
 * again when the connection is gone, and prints what happened as one line of JSON.
 */

import { setTimeout as sleep } from "node:timers/promises";
import { Area, Block, Client, Parameter, S7Error } from "../src/index.js";

const DB = 2;
const DB_SIZE = 65536;
const LONGEST = 1200;

const [host, port, seconds, seed] = process.argv.slice(2);
if (seed === undefined) {
  console.error("usage: stress.js HOST PORT SECONDS SEED");
  process.exit(2);
}

let state = (Number(seed) * 2654435761) >>> 0 || 1;
function below(bound: number): number {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) % bound;
}

const result = {
  ok: 0,
  errors: 0,
  connects: 0,
  mismatches: 0,
  wrong_size: 0,
  unexpected: [] as string[],
  slowest_ms: 0,
  recovered: false,
};
let start = 0;
/** What the last successful write left at `start`. */
let written = Buffer.alloc(0);

function compare(got: Uint8Array, want: Uint8Array): void {
  if (got.length !== want.length) result.wrong_size++;
  else if (Buffer.compare(got, want) !== 0) result.mismatches++;
}

async function writeAndRead(client: Client): Promise<void> {
  written = Buffer.alloc(0);
  const data = Buffer.from(Array.from({ length: 1 + below(LONGEST) }, () => below(256)));
  start = below(DB_SIZE - data.length);
  await client.dbWrite(DB, start, data);
  written = data;
  compare(await client.dbRead(DB, start, data.length), data);
}

async function readItems(client: Client): Promise<void> {
  if (written.length < 8) return writeAndRead(client);
  const items = Array.from({ length: 5 }, () => {
    const size = 1 + below(Math.min(200, written.length));
    return { area: Area.DB, dbNumber: DB, start: start + below(written.length - size + 1), size };
  });
  const [, got] = await client.readMultiVars(items);
  if (got.length !== items.length) {
    result.wrong_size++;
    return;
  }
  items.forEach((item, i) => {
    compare(got[i], written.subarray(item.start - start, item.start - start + item.size));
  });
}

async function information(client: Client): Promise<void> {
  const calls = [
    () => client.getCpuInfo(),
    () => client.getCpuState(),
    () => client.listBlocks(),
    () => client.listBlocksOfType(Block.DB, 100),
    () => client.getBlockInfo(Block.DB, 1),
    () => client.getPlcDatetime(),
    () => client.fullUpload(Block.DB, 1),
    () => client.readSzl(0x001c),
  ];
  await calls[below(calls.length)]();
}

const client = new Client();
client.connectTimeout = 0.5;
client.setParam(Parameter.RecvTimeout, 500);
const end = performance.now() + Number(seconds) * 1000;
while (performance.now() < end) {
  const began = performance.now();
  try {
    if (!client.getConnected()) {
      result.connects++;
      await client.connect(host, 0, 1, Number(port));
    } else {
      const choice = below(500);
      if (choice === 0) await client.disconnect();
      else if (choice < 250) await writeAndRead(client);
      else if (choice < 400) await readItems(client);
      else await information(client);
    }
    result.ok++;
    result.recovered = true;
  } catch (e) {
    result.errors++;
    result.recovered = false;
    console.error(String(e));
    if (!(e instanceof S7Error)) result.unexpected.push(e instanceof Error ? String(e.stack) : String(e));
    await sleep(10);
  }
  result.slowest_ms = Math.max(result.slowest_ms, Math.round(performance.now() - began));
}
await client.disconnect();
console.log(JSON.stringify(result));
