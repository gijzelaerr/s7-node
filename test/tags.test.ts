import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTag } from "../src/tags.js";

test("the text of a BOOL array keeps its count", () => {
  for (const address of ["DB1.DBX9.4:BOOL[6]", "M9.4:BOOL[6]", "I0.0:BOOL[16]"]) {
    const tag = parseTag(address);
    assert.equal(tag.toString(), address);
    assert.equal(parseTag(tag.toString()).count, tag.count);
  }
});
