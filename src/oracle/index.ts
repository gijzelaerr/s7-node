/**
 * The decoder oracle for s7-lean's conformance corpus (`conformance/v1/decode.json`): one request per
 * line in, one answer per line out. The kinds and their fields are described in s7-lean's
 * `conformance/v1/README.md` and `DecodeMain.lean`.
 */

import { answerCore } from "./core.js";
import { answerExtras } from "./extras.js";
import { answerServer } from "./server.js";
import { answerValues } from "./values.js";
import { type Answer, REJECT } from "./util.js";

type Handler = (parts: string[]) => Answer | undefined | Promise<Answer | undefined>;

const HANDLERS: Handler[] = [answerCore, answerValues, answerExtras, answerServer];

/** Answer one oracle request line. Anything a codec throws is a rejection. */
export async function answer(line: string): Promise<Answer> {
  const parts = line.split(" ").filter((part) => part !== "");
  if (parts.length === 0) return REJECT;
  for (const handler of HANDLERS) {
    try {
      const result = await handler(parts);
      if (result !== undefined) return result;
    } catch {
      return REJECT;
    }
  }
  return REJECT;
}
