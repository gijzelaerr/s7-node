/** Oracle answers for tag addresses, nodeS7 rendering, DB specifications and the value kinds. */

import { Area } from "../types.js";
import { NodeS7Tag, parseTag, renderNodes7, renderPlc4x } from "../tags.js";
import { parseSpecification, rowOffset } from "../util/db.js";
import { decodeTag, decodeValue, encodeTag, parseScalar, scalarText, type Scalar } from "./leanvalues.js";
import { type Answer, REJECT, fromHex, nat, toHex, utf8 } from "./util.js";

const AREA_NAMES = new Map<Area, string>([
  [Area.DB, "DB"],
  [Area.MK, "MK"],
  [Area.PE, "PE"],
  [Area.PA, "PA"],
]);

const textHex = (text: string): string => toHex(Buffer.from(text, "utf8"));
const dashHex = (text: string): string => (text === "" ? "-" : textHex(text));

/** `accept` and the fields, keeping empty ones as Lean's verdict does. */
const verdict = (fields: string[]): Answer => ["accept", ...fields].join(" ").trimEnd();

export function answerValues(parts: string[]): Answer | undefined {
  const [kind] = parts;
  switch (kind) {
    case "tag":
    case "noderender": {
      if (parts.length !== 3) return REJECT;
      const bytes = fromHex(parts[2]);
      const address = bytes === undefined ? undefined : utf8(bytes);
      if (address === undefined) return REJECT;
      const tag = parseTag(address, { strict: parts[1] === "1" });
      if (kind === "noderender") return verdict([textHex(renderNodes7(tag))]);
      const area = AREA_NAMES.get(tag.area);
      if (area === undefined) return REJECT;
      return verdict([
        tag instanceof NodeS7Tag ? "nodes7" : "plc4x",
        area,
        String(tag.dbNumber),
        String(tag.byteOffset),
        String(tag.bit),
        textHex(tag.datatype),
        String(tag.count),
        textHex(renderPlc4x(tag)),
      ]);
    }
    case "dbspec": {
      if (parts.length !== 2) return REJECT;
      const bytes = fromHex(parts[1]);
      const text = bytes === undefined ? undefined : utf8(bytes);
      if (text === undefined) return REJECT;
      const fields: string[] = [];
      for (const [name, entry] of parseSpecification(text)) {
        const off = rowOffset(entry);
        const offText = off === undefined ? "-" : off[1] === undefined ? String(off[0]) : `${off[0]}.${off[1]}`;
        fields.push(`${dashHex(name)}:${dashHex(entry.index)}:${dashHex(entry.type)}:${offText}`);
      }
      return verdict(fields);
    }
    case "value": {
      if (parts.length !== 3) return REJECT;
      const bytes = fromHex(parts[2]);
      if (bytes === undefined) return REJECT;
      const out = decodeValue(parts[1], Array.from(bytes));
      return out === undefined ? REJECT : verdict(out);
    }
    case "tagvalue": {
      if (parts.length !== 5) return REJECT;
      const count = nat(parts[2]);
      const bit = nat(parts[3]);
      const bytes = fromHex(parts[4]);
      if (count === undefined || bit === undefined || bytes === undefined) return REJECT;
      const values = decodeTag(parts[1], count, bit, Array.from(bytes));
      return values === undefined ? REJECT : verdict(values.map(scalarText));
    }
    case "tagencode": {
      if (parts.length !== 6) return REJECT;
      const count = nat(parts[2]);
      const bit = nat(parts[3]);
      const current = fromHex(parts[4]);
      if (count === undefined || bit === undefined || current === undefined) return REJECT;
      const values: Scalar[] = [];
      for (const text of parts[5].split(",")) {
        const v = parseScalar(parts[1], text);
        if (v === undefined) return REJECT;
        values.push(v);
      }
      const out = encodeTag(parts[1], count, bit, Array.from(current), values);
      return out === undefined ? REJECT : verdict([toHex(Uint8Array.from(out))]);
    }
    default:
      return undefined;
  }
}
