import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startIocMailboxProxy } from "@/runtime/ioc-mailbox-proxy";

describe("Universal localhost OpenAI-compatible IoC Mailbox Proxy", () => {
  it("enforces bearer auth, parks chat_bot tickets, and replays answers in OpenAI format", async () => {
    const proxy = await startIocMailboxProxy({
      runId: "run_test_01",
      aiMode: "custom_ai",
      answers: ["replayed-step-1"],
    });
    try {
      // 1. Unauthorized call rejected
      const unauth = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "chat_bot", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(unauth.status, 401);

      // 2. Step 1 replays cached answer as standard OpenAI chat.completion JSON
      const step1 = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${proxy.apiKey}`,
        },
        body: JSON.stringify({ model: "chat_bot", messages: [{ role: "user", content: "step 1" }] }),
      });
      assert.equal(step1.status, 200);
      const step1Json = (await step1.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(step1Json.choices[0]?.message.content, "replayed-step-1");
      assert.equal(proxy.getPendingTicket(), null);

      // 3. Step 2 has no cached answer -> parks ticket with required_format: 'json'
      const step2 = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${proxy.apiKey}`,
        },
        body: JSON.stringify({
          model: "chat_bot",
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: "step 2 json" }],
        }),
      });
      assert.equal(step2.status, 202);
      const ticket = proxy.getPendingTicket();
      assert.ok(ticket);
      assert.equal(ticket.step_index, 2);
      assert.equal(ticket.required_format, "json");
      assert.equal(ticket.messages.length, 1);
    } finally {
      await proxy.close();
    }
  });
});
