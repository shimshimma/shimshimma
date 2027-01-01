import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAliasedClientId,
  formatClientAlias,
  generateClientAlias,
  parseAliasedClientId,
} from "@/core/client-alias";

describe("client alias helpers", () => {
  it("generates, builds, parses, and formats aliased client IDs", () => {
    const alias = generateClientAlias();
    assert.ok(alias.includes("-"));
    const id = buildAliasedClientId("gemini", alias);
    const parsed = parseAliasedClientId(id);
    assert.equal(parsed.family, "gemini");
    assert.equal(parsed.alias, alias);
    assert.ok(formatClientAlias(alias).length > 0);
  });
});
