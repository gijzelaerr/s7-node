/**
 * Python's notion of whitespace (str.isspace, the `\s` of a str regex), for parsers that must read text
 * the way python-snap7 does. JavaScript's `\s` differs: it lacks U+001C..U+001F and U+0085 and adds U+FEFF.
 */

/** The characters Python's str.isspace() accepts, as a regex character-class body. */
export const PY_SPACE_CLASS =
  "\\t\\n\\x0b\\x0c\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

const LEADING = new RegExp(`^[${PY_SPACE_CLASS}]+`, "u");
const TRAILING = new RegExp(`[${PY_SPACE_CLASS}]+$`, "u");
const SPACE = new RegExp(`^[${PY_SPACE_CLASS}]$`, "u");

/** Python's str.strip(). */
export function pyStrip(text: string): string {
  return text.replace(LEADING, "").replace(TRAILING, "");
}

/** Python's str.lstrip(). */
export function pyLstrip(text: string): string {
  return text.replace(LEADING, "");
}

/** Python's str.rstrip(). */
export function pyRstrip(text: string): string {
  return text.replace(TRAILING, "");
}

/** Python's str.isspace() for one character. */
export function pyIsSpace(char: string): boolean {
  return SPACE.test(char);
}
