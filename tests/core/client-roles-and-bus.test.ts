import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildTieredClientId,
  canClientAccessShimTier,
  canClientAcceptDelegation,
  canClientSubmitJobs,
  friendlyClientRoleLabel,
  friendlyClientTierLabel,
  getBaseClientId,
  inferClientTierFromId,
  normalizeClientTier,
  resolveClientRolePolicy,
  resolveClientTier,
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

describe("client-tiers (free vs paid)", () => {
  it("normalizes, infers, and resolves client tiers and tiered IDs", () => {
    assert.equal(normalizeClientTier("free"), "free");
    assert.equal(normalizeClientTier(" PAID "), "paid");
    assert.equal(normalizeClientTier("enterprise"), null);

    assert.equal(inferClientTierFromId("gemini"), "free");
    assert.equal(inferClientTierFromId("gemini-paid"), "paid");
    assert.equal(inferClientTierFromId("gemini_paid"), "paid");
    assert.equal(inferClientTierFromId("paid-gemini"), "paid");
    assert.equal(inferClientTierFromId("paid_muse"), "paid");
    assert.equal(inferClientTierFromId("unpaid"), "free");

    assert.equal(resolveClientTier({ tier: "paid", clientId: "gemini" }), "paid");
    assert.equal(resolveClientTier({ tier: "free", clientId: "gemini-paid" }), "free");
    assert.equal(resolveClientTier({ clientId: "gemini-paid" }), "paid");
    assert.equal(resolveClientTier({ clientId: "gemini" }), "free");

    assert.equal(getBaseClientId("gemini-paid"), "gemini");
    assert.equal(getBaseClientId("paid-gemini"), "gemini");
    assert.equal(getBaseClientId("gemini"), "gemini");
    assert.equal(buildTieredClientId("gemini", "paid"), "gemini-paid");
    assert.equal(buildTieredClientId("gemini-paid", "free"), "gemini");
    assert.equal(friendlyClientTierLabel("free"), "Free");
    assert.equal(friendlyClientTierLabel("paid"), "Paid");
  });

  it("gates paid shim tasks behind paid clients only when enforced", () => {
    assert.equal(
      canClientAccessShimTier({
        clientId: "gemini",
        clientTier: "free",
        shimTier: "paid",
        enforcePaidClientGate: false,
      }).ok,
      true,
    );

    assert.equal(
      canClientAccessShimTier({
        clientId: "gemini",
        clientTier: "free",
        shimTier: "free",
        enforcePaidClientGate: true,
      }).ok,
      true,
    );

    assert.equal(
      canClientAccessShimTier({
        clientId: "amplify_ui",
        clientTier: "free",
        shimTier: "paid",
        enforcePaidClientGate: true,
      }).ok,
      true,
    );

    assert.equal(
      canClientAccessShimTier({
        clientId: "gemini-paid",
        clientTier: "paid",
        shimTier: "paid",
        enforcePaidClientGate: true,
      }).ok,
      true,
    );

    const blocked = canClientAccessShimTier({
      clientId: "gemini",
      clientTier: "free",
      shimTier: "paid",
      enforcePaidClientGate: true,
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.code, "CLIENT_TIER_REQUIRED");
      assert.ok(blocked.hint.includes("gemini-paid"));
    }
  });
});
