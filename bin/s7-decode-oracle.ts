#!/usr/bin/env node
/**
 * Decoder oracle: reads one request per line on standard input and writes one answer per line, for
 * s7-lean's `integration/conformance.py check-oracle`.
 */

import { createInterface } from "node:readline";
import { answer } from "../src/oracle/index.js";

const output: string[] = [];
const flush = (): void => {
  if (output.length > 0) {
    process.stdout.write(output.join(""));
    output.length = 0;
  }
};

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  output.push(answer(line.trim()) + "\n");
  if (output.length >= 256) flush();
});
lines.on("close", flush);
