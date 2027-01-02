// src/runtime/ioc-mailbox-proxy.ts
// Universal localhost OpenAI-compatible Mailbox Reverse Proxy (http://127.0.0.1:<port>/v1/chat/completions)
// Enables unmodified Python or JS libraries (google-adk, strands, dspy, instructor, etc.)
// to route LLM calls back to the connected chat client via Shim Inversion of Control (IoC),
// with optional hybrid routing of bulk/external rollout calls to Cloudflare Workers AI or OpenRouter.
import http from "node:http";
import type net from "node:net";
import crypto from "node:crypto";
import { logDebug, logInfo, logWarn } from "@/core/logger";
import { withSmartRetry } from "@/core/retry";
import { getResolvedSecretSync } from "@/core/secrets-store";
import { callCloudflareChat } from "@/runtime/engines/cloudflare";
import { callOpenRouterChat } from "@/runtime/engines/openrouter";
import type { ShimAiTicket } from "@/runtime/types";

export interface IocRoutingConfig {
  external_rollout_model?: string;
}

export interface IocMailboxProxyOptions {
  runId: string;
  aiMode: "api" | "custom_ai";
  answers?: string[];
  routing?: IocRoutingConfig;
  port?: number;
  maxBodyBytes?: number;
}

export interface IocMailboxProxyHandle {
  url: string;
  baseUrl: string;
  apiKey: string;
  port: number;
  getPendingTicket(): ShimAiTicket | null;
  getAnswerCount(): number;
  close(): Promise<void>;
}

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

function buildOpenAiCompletionPayload(model: string, content: string): Record<string, unknown> {
  return {
    id: `chatcmpl_${crypto.randomBytes(12).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: 0,
      completion_tokens: Math.ceil(content.length / 4),
      total_tokens: Math.ceil(content.length / 4),
    },
  };
}

export function shouldRouteExternally(requestedModel: string, routing?: IocRoutingConfig): string | null {
  const ext = routing?.external_rollout_model?.trim();
  if (!ext) return null;
  const normalized = requestedModel.trim().toLowerCase();
  if (!normalized || normalized === "chat_bot" || normalized === "chat-bot" || normalized === "custom_ai") {
    return null;
  }
  if (normalized === ext.toLowerCase() || normalized.startsWith("@cf/") || normalized.startsWith("@hf/")) {
    return requestedModel.trim();
  }
  // If an external_rollout_model is configured and the caller did not explicitly ask for chat_bot,
  // route non-chat_bot aliases (e.g., "rollout", "fast") to external_rollout_model.
  if (normalized === "rollout" || normalized === "external" || normalized === "fast") {
    return ext;
  }
  return null;
}

export async function executeExternalRollout(
  model: string,
  messages: Array<{ role: string; content: unknown }>,
): Promise<string> {
  const flatPrompt = messages
    .map((m) => {
      const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      return `${m.role.toUpperCase()}: ${text}`;
    })
    .join("\n\n");

  if (model.startsWith("@cf/") || model.startsWith("@hf/")) {
    const res = await callCloudflareChat({
      model,
      prompt: flatPrompt,
    });
    if (!res.ok) {
      throw new Error(res.error ?? "Cloudflare external rollout failed.");
    }
    return res.reply;
  }

  const res = await callOpenRouterChat({
    model,
    prompt: flatPrompt,
  });
  if (!res.ok) {
    throw new Error(res.error ?? "OpenRouter external rollout failed.");
  }
  return res.reply;
}

export async function startIocMailboxProxy(
  opts: IocMailboxProxyOptions,
): Promise<IocMailboxProxyHandle> {
  const apiKey = `shim_ioc_${crypto.randomBytes(16).toString("hex")}`;
  const answers = Array.isArray(opts.answers) ? opts.answers : [];
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  let answerIndex = 0;
  let pendingTicket: ShimAiTicket | null = null;

  const handleRequest: http.RequestListener = (req, res) => {
    void processRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "IoC mailbox request failed." } }));
    });
  };
  async function processRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, run_id: opts.runId, ai_mode: opts.aiMode }));
      return;
    }

    if (req.method !== "POST" || (urlPath !== "/v1/chat/completions" && urlPath !== "/chat/completions")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Unsupported route ${req.method} ${urlPath}` } }));
      return;
    }

    // Verify per-run bearer token to prevent cross-process localhost spoofing
    const authHeader = String(req.headers.authorization ?? "");
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (token !== apiKey) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid IoC mailbox token." } }));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBodyBytes) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Request body exceeds IoC mailbox limit." } }));
          return;
        }
        chunks.push(buf);
      }
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Failed reading request stream." } }));
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid JSON payload." } }));
      return;
    }

    const requestedModel = typeof body.model === "string" ? body.model : "chat_bot";
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    const messages: ShimAiTicket["messages"] = [];
    for (const m of rawMessages.slice(0, 32)) {
      if (!m || typeof m !== "object" || Array.isArray(m)) continue;
      const item = m as Record<string, unknown>;
      const role = String(item.role ?? "user");
      if (!["system", "user", "assistant"].includes(role)) continue;
      messages.push({
        role: role as "system" | "user" | "assistant",
        content: typeof item.content === "string" ? item.content.slice(0, 24_000) : item.content,
      });
    }

    if (messages.length === 0) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "messages array is required." } }));
      return;
    }

    // 1. Optional Hybrid Routing to external rollout provider
    const externalModel = shouldRouteExternally(requestedModel, opts.routing);
    if (externalModel || opts.aiMode === "api") {
      const targetModel = externalModel ?? requestedModel;
      try {
        logDebug("ioc.mailbox.external_rollout", {
          component: "ioc-mailbox",
          run_id: opts.runId,
          model: targetModel,
        });
        const text = await withSmartRetry(() => executeExternalRollout(targetModel, messages), { maxAttempts: 3, baseDelayMs: 350, maxDelayMs: 5_000, label: `ioc.rollout.${targetModel}` });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(buildOpenAiCompletionPayload(targetModel, text)));
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logWarn("ioc.mailbox.external_rollout_failed", {
          component: "ioc-mailbox",
          run_id: opts.runId,
          model: targetModel,
          error: msg,
        });
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: msg } }));
        return;
      }
    }

    // 2. Chat-Bot IoC replay or ticket yield
    const idx = answerIndex++;
    const supplied = answers[idx];
    if (typeof supplied === "string") {
      logDebug("ioc.mailbox.replay_answer", {
        component: "ioc-mailbox",
        run_id: opts.runId,
        step_index: idx + 1,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildOpenAiCompletionPayload(requestedModel, supplied)));
      return;
    }

    const responseFormat =
      body.response_format && typeof body.response_format === "object"
        ? (body.response_format as Record<string, unknown>)
        : null;
    const requiredFormat =
      responseFormat?.type === "json_object" || responseFormat?.type === "json_schema"
        ? "json"
        : "text";

    pendingTicket = {
      ticket_id: `tkt_${opts.runId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-24)}_${idx + 1}`,
      model_hint: requestedModel.slice(0, 120),
      required_format: requiredFormat,
      messages,
      step_index: idx + 1,
    };

    logInfo("ioc.mailbox.ticket_parked", {
      component: "ioc-mailbox",
      run_id: opts.runId,
      ticket_id: pendingTicket.ticket_id,
      step_index: pendingTicket.step_index,
    });

    // Return 202 with structured park sentinel so the caller exits cleanly and
    // the runner converts pendingTicket into a ShimAiTicketYield.
    res.writeHead(202, { "Content-Type": "application/json", "X-Shim-IoC-Parked": "1" });
    res.end(
      JSON.stringify({
        error: {
          type: "ioc_ticket_parked",
          code: "NEEDS_AI",
          message: "IoC ticket parked for connected chat client.",
          ticket_id: pendingTicket.ticket_id,
        },
      }),
    );
  }
  const server = http.createServer(handleRequest);

  server.keepAliveTimeout = 5_000;
  server.headersTimeout = 10_000;
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : opts.port ?? 0;
  const baseUrl = `http://127.0.0.1:${boundPort}/v1`;

  return {
    url: `http://127.0.0.1:${boundPort}`,
    baseUrl,
    apiKey,
    port: boundPort,
    getPendingTicket: () => pendingTicket,
    getAnswerCount: () => answerIndex,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        sockets.clear();
        server.close(() => resolve());
      }),
  };
}

// Re-export secret helper reference for diagnostics
export function hasExternalRolloutCredentials(): { cloudflare: boolean; openrouter: boolean } {
  return {
    cloudflare: Boolean(
      getResolvedSecretSync("CLOUDFLARE_API_TOKEN") && getResolvedSecretSync("CLOUDFLARE_ACCOUNT_ID"),
    ),
    openrouter: Boolean(getResolvedSecretSync("OPENROUTER_API_KEY")),
  };
}
