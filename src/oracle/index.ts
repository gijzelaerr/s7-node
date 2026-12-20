/**
 * The decoder oracle for s7-lean's conformance corpus (`conformance/v1/decode.json`): one request per
 * line in, one answer per line out. The kinds and their fields are described in s7-lean's
 * `conformance/v1/README.md` and `DecodeMain.lean`.
 */

import { answerCore } from "./core.js";
import { answerValues } from "./values.js";
import { type Answer, REJECT } from "./util.js";

type Handler = (parts: string[]) => Answer | undefined;

const HANDLERS: Handler[] = [answerCore, answerValues];

/** Answer one oracle request line. Anything a codec throws is a rejection. */
export function answer(line: string): Answer {
  const parts = line.split(" ").filter((part) => part !== "");
  if (parts.length === 0) return REJECT;
  for (const handler of HANDLERS) {
    try {
      const result = handler(parts);
      if (result !== undefined) return result;
    } catch {
      return REJECT;
    }
  }
  return REJECT;
}

/** Register another kind handler (used as the oracle grows). */
export function registerHandler(handler: Handler): void {
  HANDLERS.push(handler);
}
