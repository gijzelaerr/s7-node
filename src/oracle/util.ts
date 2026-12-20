/** Shared helpers of the decoder oracle. */

export type Answer = string;
export const REJECT: Answer = "reject";

/** `accept` followed by the fields. */
export function accept(...fields: string[]): Answer {
  return ["accept", ...fields.filter((field) => field !== "")].join(" ");
}

/** Lower-case hex of bytes, empty for none (the field then disappears from the answer). */
export function toHex(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("hex");
}

/** Lower-case hex of bytes, `-` for none. */
export function bytesHex(data: Uint8Array): string {
  return data.length === 0 ? "-" : toHex(data);
}

/** Bytes of a hex argument (`-` is empty), or undefined when it is not hex. */
export function fromHex(text: string | undefined): Buffer | undefined {
  if (text === undefined) return undefined;
  if (text === "-") return Buffer.alloc(0);
  if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) return undefined;
  return Buffer.from(text, "hex");
}

/** A decimal natural number argument, or undefined. */
export function nat(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** A decimal integer argument (optionally signed), or undefined. */
export function int(text: string | undefined): number | undefined {
  if (text === undefined || !/^[+-]?\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Text of UTF-8 bytes, or undefined when they are not valid UTF-8. */
export function utf8(data: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
}
