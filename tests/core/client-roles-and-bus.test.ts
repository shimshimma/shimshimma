import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAliasedClientId,
  deriveDeterministicAlias,
  formatClientAlias,
  generateClientAlias,
  normalizeClientAlias,
  parseAliasedClientId,
} from "@/core/client-alias";
import {
  canClientAcceptDelegation,
  canClientSubmitJobs,
  friendlyClientRoleLabel,
  resolveClientRolePolicy,
} from "@/core/client-roles";

describe("client-roles", () => {
  it("resolves explicit roles cleanly", () => {
    const consumer = resolveClientRolePolicy({ role: "consumer", capabilities: ["skill"] });
    assert.equal(consumer.role, "consumer");
    assert.equal(consumer.accepts_delegations, false);
    assert.equal(consumer.can_request, true);
    assert.deepEqual(consumer.accepted_action_types, []);

    const provider = resolveClientRolePolicy({
      role: "provider",
      accepted_action_types: ["skill", "flow"],
    });
    assert.equal(provider.role, "provider");
    assert.equal(provider.accepts_delegations, true);
    assert.equal(provider.can_request, false);
    assert.deepEqual(provider.accepted_action_types, ["skill", "flow"]);

    const both = resolveClientRolePolicy({ role: "both" });
    assert.equal(both.role, "both");
    assert.equal(both.accepts_delegations, true);
    assert.equal(both.can_request, true);
  });

  it("handles boolean flags and backwards-compatible defaults", () => {
    assert.equal(resolveClientRolePolicy({}).role, "consumer");
    assert.equal(resolveClientRolePolicy({ capabilities: ["image_generation"] }).role, "both");
    assert.equal(resolveClientRolePolicy({ accepts_delegations: false }).role, "consumer");
    assert.equal(
      resolveClientRolePolicy({ accepts_delegations: true, can_request: false }).role,
      "provider",
    );
    assert.equal(
      resolveClientRolePolicy({ accepts_delegations: true, can_request: true }).role,
      "both",
    );
  });

  it("enforces delegation acceptance and action type restrictions", () => {
    const consumer = resolveClientRolePolicy({ role: "consumer" });
    const rejectedConsumer = canClientAcceptDelegation(consumer, "prompt");
    assert.equal(rejectedConsumer.ok, false);
    if (!rejectedConsumer.ok) {
      assert.equal(rejectedConsumer.code, "TARGET_NOT_PROVIDER");
    }

    const skillProvider = resolveClientRolePolicy({
      role: "provider",
      accepted_action_types: ["skill", "flow"],
    });
    assert.equal(canClientAcceptDelegation(skillProvider, "skill").ok, true);
    assert.equal(canClientAcceptDelegation(skillProvider, "flow").ok, true);
    const rejectedType = canClientAcceptDelegation(skillProvider, "prompt");
    assert.equal(rejectedType.ok, false);
    if (!rejectedType.ok) {
      assert.equal(rejectedType.code, "ACTION_TYPE_NOT_ACCEPTED");
    }
  });

  it("enforces submit_job permissions for provider-only clients", () => {
    assert.equal(canClientSubmitJobs(resolveClientRolePolicy({ role: "consumer" })).ok, true);
    assert.equal(canClientSubmitJobs(resolveClientRolePolicy({ role: "both" })).ok, true);
    const providerCheck = canClientSubmitJobs(resolveClientRolePolicy({ role: "provider" }));
    assert.equal(providerCheck.ok, false);
    if (!providerCheck.ok) {
      assert.equal(providerCheck.code, "CLIENT_PROVIDER_ONLY");
    }
    assert.equal(friendlyClientRoleLabel("consumer"), "Consumer");
    assert.equal(friendlyClientRoleLabel("provider"), "Provider");
    assert.equal(friendlyClientRoleLabel("both"), "Consumer & Provider");
  });
});

describe("client-alias (two-word memorable aliases)", () => {
  it("generates, normalizes, formats, and derives deterministic aliases", () => {
    const gen = generateClientAlias();
    assert.match(gen, /^[a-z]+-[a-z]+$/);

    assert.equal(normalizeClientAlias("  Fuzzy Ferret  "), "fuzzy-ferret");
    assert.equal(normalizeClientAlias("CALM_OTTER"), "calm-otter");
    assert.equal(normalizeClientAlias("x"), null);

    assert.equal(formatClientAlias("fuzzy-ferret"), "Fuzzy Ferret");
    assert.equal(deriveDeterministicAlias("abc"), deriveDeterministicAlias("abc"));
    assert.match(deriveDeterministicAlias("abc"), /^[a-z]+-[a-z]+$/);
  });

  it("builds and parses aliased client IDs cleanly", () => {
    assert.equal(buildAliasedClientId("gemini", "fuzzy-ferret"), "gemini-fuzzy-ferret");
    assert.equal(buildAliasedClientId("gemini-fuzzy-ferret", "fuzzy-ferret"), "gemini-fuzzy-ferret");

    const parsed = parseAliasedClientId("gemini-fuzzy-ferret");
    assert.equal(parsed.family, "gemini");
    assert.equal(parsed.alias, "fuzzy-ferret");
    assert.equal(parsed.aliasLabel, "Fuzzy Ferret");

    const plain = parseAliasedClientId("claude");
    assert.equal(plain.family, "claude");
    assert.equal(plain.alias, null);
    assert.equal(plain.aliasLabel, null);
  });
});
