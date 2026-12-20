/**
 * The client against python-snap7's server emulator. integration/run.py starts the emulator and sets
 * S7_EMULATOR=host:port; without it these tests are skipped.
 */

import { test } from "node:test";
import { clientSuite } from "./suite.js";

const target = process.env.S7_EMULATOR;
if (target === undefined) {
  test("python-snap7 emulator (set S7_EMULATOR, or run integration/run.py)", { skip: true }, () => {});
} else {
  const at = target.lastIndexOf(":");
  clientSuite("python-snap7 emulator", () => ({ host: target.slice(0, at), port: Number(target.slice(at + 1)) }));
}
