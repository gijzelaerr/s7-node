/**
 * Strict text encodings for STRING, FSTRING, CHAR and WSTRING values, as Python's codecs behave: an
 * unencodable character or an undecodable byte is an error, never a silent replacement.
 */

/** The single-byte and UTF-8 encodings STRING and FSTRING values accept. */
export type StringEncoding = "latin-1" | "latin1" | "ascii" | "utf-8" | "utf8";

function normalize(encoding: string): "latin1" | "ascii" | "utf8" {
  const e = encoding.toLowerCase().replace(/_/g, "-");
  if (e === "latin-1" || e === "latin1" || e === "iso-8859-1" || e === "iso8859-1") return "latin1";
  if (e === "ascii" || e === "us-ascii") return "ascii";
  if (e === "utf-8" || e === "utf8") return "utf8";
  throw new RangeError(`unknown encoding: ${encoding}`);
}

/** Encode text; throws for a character the encoding cannot hold. */
export function encodeText(text: string, encoding: string = "latin-1"): Buffer {
  const e = normalize(encoding);
  if (e === "utf8") {
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)) {
      throw new RangeError("surrogates not allowed in UTF-8 text");
    }
    return Buffer.from(text, "utf8");
  }
  const limit = e === "ascii" ? 0x7f : 0xff;
  const out = Buffer.alloc(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > limit)
      throw new RangeError(`'${e}' codec can't encode character U+${code.toString(16).toUpperCase().padStart(4, "0")}`);
    out[i] = code;
  }
  return out;
}

/** Decode bytes; throws for bytes the encoding cannot read. */
export function decodeText(data: Uint8Array, encoding: string = "latin-1"): string {
  const e = normalize(encoding);
  if (e === "utf8") return new TextDecoder("utf-8", { fatal: true }).decode(data);
  let out = "";
  for (const byte of data) {
    if (e === "ascii" && byte > 0x7f) throw new RangeError("'ascii' codec can't decode byte");
    out += String.fromCharCode(byte);
  }
  return out;
}

/** UTF-16BE code units of text; lone surrogates are refused, as Python's utf-16-be codec does. */
export function encodeUtf16be(text: string): Buffer {
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)) {
    throw new RangeError("'utf-16-be' codec can't encode a lone surrogate");
  }
  const out = Buffer.alloc(text.length * 2);
  for (let i = 0; i < text.length; i++) out.writeUInt16BE(text.charCodeAt(i), i * 2);
  return out;
}

/** Text of UTF-16BE bytes; an odd length or a lone surrogate is an error. */
export function decodeUtf16be(data: Uint8Array): string {
  if (data.length % 2 !== 0) throw new RangeError("truncated UTF-16BE data");
  const units: number[] = [];
  for (let i = 0; i < data.length; i += 2) units.push((data[i] << 8) | data[i + 1]);
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (u >= 0xd800 && u <= 0xdbff) {
      const next = units[i + 1];
      if (next === undefined || next < 0xdc00 || next > 0xdfff)
        throw new RangeError("lone high surrogate in UTF-16BE data");
      i++;
    } else if (u >= 0xdc00 && u <= 0xdfff) {
      throw new RangeError("lone low surrogate in UTF-16BE data");
    }
  }
  let out = "";
  for (let i = 0; i < units.length; i += 4096) out += String.fromCharCode(...units.slice(i, i + 4096));
  return out;
}

/** The Unicode code points of text (Python's len() counts these). */
export function codePoints(text: string): number[] {
  return Array.from(text, (c) => c.codePointAt(0) ?? 0);
}
