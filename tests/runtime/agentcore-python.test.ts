import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  InvokeCodeInterpreterCommand,
  StartCodeInterpreterSessionCommand,
} from "@aws-sdk/client-bedrock-agentcore";
import {
  isAgentCorePythonConfigured,
  resetAgentCoreSessionCacheForTests,
  runPythonShimInAgentCore,
  runPythonShimReadyInAgentCore,
  type AgentCoreClientLike,
} from "@/runtime/engines/agentcore-python";
import { validateShimSecretsPolicy } from "@/runtime/js-runner";
import { detectPythonEnvironment } from "@/runtime/python-runner";
import { isShimAiTicketYield } from "@/runtime/types";

function streamOf(stdout: string, stderr = "", exitCode = 0) {
  return (async function* () {
    yield {
      result: {
        content: [],
        structuredContent: { stdout, stderr, exitCode, executionTime: 0.05 },
        isError: exitCode !== 0,
      },
    };
  })();
}

describe("Bedrock AgentCore Code Interpreter engine", () => {
  const prevId = process.env.AGENTCORE_CODE_INTERPRETER_ID;
  const prevIam = process.env.AGENTCORE_USE_IAM_ROLE;
  const prevBackend = process.env.SHIM_PYTHON_BACKEND;

  afterEach(() => {
    resetAgentCoreSessionCacheForTests();
    if (prevId === undefined) delete process.env.AGENTCORE_CODE_INTERPRETER_ID;
    else process.env.AGENTCORE_CODE_INTERPRETER_ID = prevId;
    if (prevIam === undefined) delete process.env.AGENTCORE_USE_IAM_ROLE;
    else process.env.AGENTCORE_USE_IAM_ROLE = prevIam;
    if (prevBackend === undefined) delete process.env.SHIM_PYTHON_BACKEND;
    else process.env.SHIM_PYTHON_BACKEND = prevBackend;
  });

  it("denies AGENTCORE credentials inside custom shim secret policies", () => {
    const check = validateShimSecretsPolicy([
      "AGENTCORE_BRIDGE_ACCESS_KEY_ID",
      "AGENTCORE_BRIDGE_SECRET_ACCESS_KEY",
      "AGENTCORE_CODE_INTERPRETER_ID",
    ]);
    assert.equal(check.valid, false);
    assert.equal(check.deniedSecrets.length, 3);
  });

  it("reports AgentCore backend from detectPythonEnvironment and honors SHIM_PYTHON_BACKEND=local", async () => {
    process.env.AGENTCORE_CODE_INTERPRETER_ID = "shim_python_public-123";
    process.env.AGENTCORE_USE_IAM_ROLE = "true";
    assert.equal(isAgentCorePythonConfigured(), true);

    delete process.env.SHIM_PYTHON_BACKEND;
    const acEnv = await detectPythonEnvironment();
    assert.equal(acEnv.available, true);
    assert.equal(acEnv.backend, "agentcore");
    assert.equal(acEnv.agentCoreId, "shim_python_public-123");

    process.env.SHIM_PYTHON_BACKEND = "local";
    const localEnv = await detectPythonEnvironment();
    assert.notEqual(localEnv.backend, "agentcore");
  });

  it("starts a session, installs validated packages, reuses warm session, and handles expiry recovery", async () => {
    let startCount = 0;
    const commands: string[] = [];
    const writtenPaths: string[] = [];
    let expireNext = false;

    const mockClient: AgentCoreClientLike = {
      async send(cmd: unknown) {
        if (cmd instanceof StartCodeInterpreterSessionCommand) {
          startCount += 1;
          return {
            codeInterpreterIdentifier: cmd.input.codeInterpreterIdentifier,
            sessionId: `sess_${startCount}`,
            createdAt: new Date(),
          };
        }
        if (cmd instanceof InvokeCodeInterpreterCommand) {
          if (expireNext) {
            expireNext = false;
            const err = new Error("Session expired");
            err.name = "ResourceNotFoundException";
            throw err;
          }
          if (cmd.input.name === "writeFiles") {
            for (const f of cmd.input.arguments?.content ?? []) {
              writtenPaths.push(f.path ?? "");
            }
            return { sessionId: cmd.input.sessionId, stream: streamOf("", "", 0) };
          }
          if (cmd.input.name === "executeCommand") {
            const command = cmd.input.arguments?.command ?? "";
            commands.push(command);
            if (command.includes("env -i")) {
              return {
                sessionId: cmd.input.sessionId,
                stream: streamOf(
                  '\n__SHIMSHIMMA_RESULT__:{"ready":true,"status":"succeeded","summary":"ok","outputs":[]}\n',
                ),
              };
            }
            return { sessionId: cmd.input.sessionId, stream: streamOf("", "", 0) };
          }
        }
        throw new Error("Unexpected command");
      },
    } as AgentCoreClientLike;

    const ready = await runPythonShimReadyInAgentCore(
      {
        shimVersionId: "demo-py@1.0.0",
        sourceCode: "def ready(ctx): return {'ready': True, 'summary': 'ok'}",
        entrypoint: "main.py",
        manifest: { packages: ["sympy==1.13.0", "duckdb"] },
      },
      { client: mockClient, interpreterId: "interp-abc" },
    );
    assert.equal(ready.ready, true);
    assert.equal(startCount, 1);
    assert.ok(commands[0]?.includes("pip install"));
    assert.ok(commands[0]?.includes("'duckdb' 'sympy==1.13.0'"));
    assert.ok(writtenPaths.some((p) => p.endsWith("/_shim_harness.py")));
    assert.ok(writtenPaths.some((p) => p.endsWith("/main.py")));
    assert.ok(writtenPaths.some((p) => p.endsWith("/_shim_payload.json")));

    // Second invocation reuses the warm session
    const run2 = await runPythonShimInAgentCore(
      {
        shimVersionId: "demo-py@1.0.0",
        sourceCode: "def run(i, c): return {'status': 'succeeded', 'summary': 'ok', 'outputs': []}",
        entrypoint: "main.py",
        manifest: { packages: ["sympy==1.13.0", "duckdb"] },
        task: "compute",
        params: {},
      },
      { client: mockClient, interpreterId: "interp-abc" },
    );
    assert.equal(run2.status, "succeeded");
    assert.equal(startCount, 1);

    // Expired session triggers one automatic restart
    expireNext = true;
    const run3 = await runPythonShimInAgentCore(
      {
        shimVersionId: "demo-py@1.0.0",
        sourceCode: "def run(i, c): return {'status': 'succeeded', 'summary': 'ok', 'outputs': []}",
        entrypoint: "main.py",
        manifest: { packages: ["sympy==1.13.0", "duckdb"] },
        task: "compute",
        params: {},
      },
      { client: mockClient, interpreterId: "interp-abc" },
    );
    assert.equal(run3.status, "succeeded");
    assert.equal(startCount, 2);
  });

  it("yields ShimAiTicketYield on __SHIMSHIMMA_TICKET__ and loops external rollouts in Amplify", async () => {
    let payloadSeen: Record<string, unknown> | null = null;
    let execRound = 0;
    const rolloutCalls: Array<{ model: string; prompt: string }> = [];

    const mockClient: AgentCoreClientLike = {
      async send(cmd: unknown) {
        if (cmd instanceof StartCodeInterpreterSessionCommand) {
          return {
            codeInterpreterIdentifier: cmd.input.codeInterpreterIdentifier,
            sessionId: "sess_ioc",
            createdAt: new Date(),
          };
        }
        if (cmd instanceof InvokeCodeInterpreterCommand) {
          if (cmd.input.name === "writeFiles") {
            const payloadFile = (cmd.input.arguments?.content ?? []).find((f) =>
              (f.path ?? "").endsWith("_shim_payload.json"),
            );
            if (payloadFile?.text) {
              payloadSeen = JSON.parse(payloadFile.text) as Record<string, unknown>;
            }
            return { sessionId: cmd.input.sessionId, stream: streamOf("", "", 0) };
          }
          if (cmd.input.name === "executeCommand") {
            const command = cmd.input.arguments?.command ?? "";
            if (!command.includes("env -i")) {
              return { sessionId: cmd.input.sessionId, stream: streamOf("", "", 0) };
            }
            execRound += 1;
            // Round 1: rollout request
            if (execRound === 1) {
              return {
                sessionId: cmd.input.sessionId,
                stream: streamOf(
                  '\n__SHIMSHIMMA_ROLLOUT__:{"model":"@cf/meta/llama-3.1-8b-instruct-fast","messages":[{"role":"user","content":"rollout prompt"}],"rollout_index":0}\n',
                ),
              };
            }
            // Round 2: verify rollout_answers populated, then return final succeeded result
            if (execRound === 2) {
              assert.deepEqual(payloadSeen?.rollout_answers, ["cf edge answer"]);
              return {
                sessionId: cmd.input.sessionId,
                stream: streamOf(
                  '\n__SHIMSHIMMA_RESULT__:{"status":"succeeded","summary":"done with cf edge answer","outputs":[]}\n',
                ),
              };
            }
            // Round 3: ticket yield
            return {
              sessionId: cmd.input.sessionId,
              stream: streamOf(
                '\n__SHIMSHIMMA_TICKET__:{"ticket_id":"tkt_1","model_hint":"chat_bot","required_format":"json","messages":[{"role":"user","content":"hi"}],"step_index":1}\n',
              ),
            };
          }
        }
        throw new Error("Unexpected command");
      },
    } as AgentCoreClientLike;

    const rolloutRes = await runPythonShimInAgentCore(
      {
        shimVersionId: "ioc-py@1.0.0",
        sourceCode: "def run(i, c): return {}",
        entrypoint: "main.py",
        manifest: { packages: [] },
        task: "agent",
        params: {},
        aiMode: "custom_ai",
        routing: { external_rollout_model: "@cf/meta/llama-3.1-8b-instruct-fast" },
      },
      {
        client: mockClient,
        interpreterId: "interp-ioc",
        rolloutExecutor: async (model, messages) => {
          rolloutCalls.push({ model, prompt: String(messages[0]?.content ?? "") });
          return "cf edge answer";
        },
      },
    );
    assert.equal(rolloutRes.status, "succeeded");
    assert.equal(rolloutRes.summary, "done with cf edge answer");
    assert.deepEqual(rolloutCalls, [
      { model: "@cf/meta/llama-3.1-8b-instruct-fast", prompt: "rollout prompt" },
    ]);

    // Ticket yield check
    await assert.rejects(
      () =>
        runPythonShimInAgentCore(
          {
            shimVersionId: "ioc-py@1.0.0",
            sourceCode: "def run(i, c): return {}",
            entrypoint: "main.py",
            manifest: { packages: [] },
            task: "agent",
            params: {},
            aiMode: "custom_ai",
          },
          { client: mockClient, interpreterId: "interp-ioc" },
        ),
      (err: unknown) => {
        assert.equal(isShimAiTicketYield(err), true);
        if (isShimAiTicketYield(err)) {
          assert.equal(err.ticket.ticket_id, "tkt_1");
          assert.equal(err.ticket.required_format, "json");
        }
        return true;
      },
    );
  });
});
