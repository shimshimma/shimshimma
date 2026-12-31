-- migrations/20261230203000_add_cloudflare_workers_shim.sql
-- Add built-in Cloudflare Workers AI & Workers API shim (cloudflare-workers@1.0.0) and default permission row.
ALTER TABLE public.shim_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shim_permissions ENABLE ROW LEVEL SECURITY;

INSERT INTO public.shim_versions (
  shim_version_id,
  tenant_id,
  shim_name,
  version,
  zip_sha256,
  ai_policy,
  status,
  manifest_json,
  permission_diff_json,
  published_at,
  origin,
  is_customized,
  baseline_sha256,
  revision,
  last_modified_by,
  readiness_status
)
VALUES (
  'cloudflare-workers@1.0.0',
  'default',
  'cloudflare-workers',
  '1.0.0',
  'sha256:ad715bba5dac6d7979b5f1d1adbcf26155e2be4f058479718f5f1371364a6335',
  'hosted_api',
  'published',
  $json${
  "schema_version": "2.0",
  "name": "cloudflare-workers",
  "version": "1.0.0",
  "ai_policy": "hosted_api",
  "runtime": "aws_bridge",
  "cost_class": "free",
  "approval_rule": "auto",
  "description": "Call Cloudflare Workers AI models (chat, compare up to 10 models, raw model inference), list deployed Workers scripts, and verify your API token.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Checks that CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are configured."
  },
  "network": ["https://api.cloudflare.com"],
  "secrets": ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
  "aws_bridge": {
    "service": "cloudflare-workers"
  },
  "tasks": [
    {
      "name": "list_models",
      "description": "List available Cloudflare Workers AI models with optional task, search, and limit filters.",
      "when_to_use": "Use first to discover exact '@cf/...' model IDs before calling ask_model, compare_models, or run_model.",
      "example_inputs": [
        { "name": "task", "mode": "inline", "value": "Text Generation" },
        { "name": "limit", "mode": "inline", "value": 25 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "live": {
            "type": "boolean",
            "default": true,
            "description": "Fetch the live model catalog from Cloudflare Workers AI (true, default) or use the curated fallback list (false)."
          },
          "task": {
            "type": "string",
            "description": "Optional task filter (e.g. 'Text Generation', 'Text Embeddings', 'Text-to-Image')."
          },
          "search": {
            "type": "string",
            "description": "Optional case-insensitive filter matched against model ID, task, or description."
          },
          "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 500,
            "default": 100,
            "description": "Maximum number of models to return (1 to 500, default: 100)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["models", "count", "source"]
      }
    },
    {
      "name": "ask_model",
      "description": "Send a prompt or multi-turn chat history to a Cloudflare Workers AI model via the OpenAI-compatible chat endpoint.",
      "when_to_use": "Use when you want a direct reply from a Workers AI model such as '@cf/meta/llama-3.3-70b-instruct-fp8-fast'.",
      "example_inputs": [
        { "name": "model", "mode": "inline", "value": "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
        { "name": "prompt", "mode": "inline", "value": "Summarize how Cloudflare Workers isolates work in 2 sentences." },
        { "name": "max_tokens", "mode": "inline", "value": 256 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "model": {
            "type": "string",
            "default": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
            "description": "Workers AI model ID (e.g. '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/openai/gpt-oss-120b', '@cf/qwen/qwen2.5-coder-32b-instruct')."
          },
          "prompt": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64000,
            "description": "Single prompt text sent to the model (provide either 'prompt' or 'messages')."
          },
          "messages": {
            "type": "array",
            "description": "Optional chat messages array of { role: 'system'|'user'|'assistant', content: string }.",
            "items": {
              "type": "object",
              "required": ["role", "content"],
              "properties": {
                "role": { "type": "string", "enum": ["system", "user", "assistant"] },
                "content": { "type": "string" }
              }
            }
          },
          "system": {
            "type": "string",
            "maxLength": 8000,
            "description": "Optional system instruction prepended to the conversation."
          },
          "temperature": {
            "type": "number",
            "minimum": 0,
            "maximum": 2,
            "description": "Optional sampling temperature from 0 (deterministic) to 2 (more varied)."
          },
          "max_tokens": {
            "type": "integer",
            "minimum": 1,
            "maximum": 16384,
            "default": 512,
            "description": "Maximum output tokens to generate (1 to 16,384, default: 512)."
          },
          "top_p": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "Optional nucleus sampling threshold from 0 to 1."
          },
          "response_format": {
            "type": "object",
            "description": "Optional structured output format (e.g. { type: 'json_object' })."
          },
          "tier": {
            "type": "string",
            "enum": ["free", "paid"],
            "description": "Optional billing tier hint ('free' by default for Workers AI daily free allowance, or 'paid')."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["results", "succeeded_count", "failed_count", "base_url"]
      }
    },
    {
      "name": "compare_models",
      "description": "Run the same prompt across up to 10 Cloudflare Workers AI models in parallel and return replies, latency, and token counts.",
      "when_to_use": "Use to compare speed, tone, and answer quality across multiple Workers AI models side by side.",
      "example_inputs": [
        { "name": "models", "mode": "inline", "value": ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/openai/gpt-oss-20b"] },
        { "name": "prompt", "mode": "inline", "value": "Give 3 practical tips for writing low-latency edge APIs." },
        { "name": "max_tokens", "mode": "inline", "value": 256 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["prompt"],
        "properties": {
          "models": {
            "type": "array",
            "items": { "type": "string" },
            "minItems": 1,
            "maxItems": 10,
            "description": "List of 1 to 10 Workers AI '@cf/...' model IDs to compare in parallel."
          },
          "prompt": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64000,
            "description": "Shared prompt sent to every selected model."
          },
          "system": {
            "type": "string",
            "maxLength": 8000,
            "description": "Optional shared system instruction."
          },
          "temperature": {
            "type": "number",
            "minimum": 0,
            "maximum": 2,
            "description": "Optional sampling temperature from 0 to 2."
          },
          "max_tokens": {
            "type": "integer",
            "minimum": 1,
            "maximum": 16384,
            "default": 512,
            "description": "Maximum output tokens per model (1 to 16,384, default: 512)."
          },
          "tier": {
            "type": "string",
            "enum": ["free", "paid"],
            "description": "Optional billing tier hint ('free' or 'paid')."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["results", "succeeded_count", "failed_count", "base_url"]
      }
    },
    {
      "name": "run_model",
      "description": "Invoke any Cloudflare Workers AI model directly via /ai/run/{model} with a custom JSON payload (supports JSON and binary image/audio outputs).",
      "when_to_use": "Use for non-chat Workers AI tasks such as embeddings, translation, classification, image generation, or audio synthesis.",
      "example_inputs": [
        { "name": "model", "mode": "inline", "value": "@cf/baai/bge-base-en-v1.5" },
        { "name": "payload", "mode": "inline", "value": { "text": ["hello edge world"] } }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["model", "payload"],
        "properties": {
          "model": {
            "type": "string",
            "description": "Cloudflare Workers AI model ID (e.g. '@cf/baai/bge-base-en-v1.5' or '@cf/black-forest-labs/flux-1-schnell')."
          },
          "payload": {
            "type": "object",
            "description": "Model-specific JSON request body forwarded to /ai/run/{model}."
          },
          "tier": {
            "type": "string",
            "enum": ["free", "paid"],
            "description": "Optional billing tier hint ('free' or 'paid')."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["model", "latency_ms"]
      }
    },
    {
      "name": "list_workers",
      "description": "List deployed Cloudflare Worker scripts in the configured account (metadata only, no secret bindings).",
      "when_to_use": "Use to inspect which Workers are currently deployed in your Cloudflare account.",
      "example_inputs": [],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {}
      },
      "output_schema": {
        "type": "object",
        "required": ["ok", "count", "workers"]
      }
    },
    {
      "name": "key_status",
      "description": "Verify CLOUDFLARE_API_TOKEN and check that CLOUDFLARE_ACCOUNT_ID is configured without exposing secrets.",
      "when_to_use": "Use to confirm Cloudflare credentials are active before running Workers AI or Workers API calls.",
      "example_inputs": [],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {}
      },
      "output_schema": {
        "type": "object",
        "required": ["configured", "valid"]
      }
    }
  ]
}$json$::jsonb,
  '{}'::jsonb,
  now(),
  'builtin',
  FALSE,
  'sha256:ad715bba5dac6d7979b5f1d1adbcf26155e2be4f058479718f5f1371364a6335',
  1,
  'system',
  'unverified'
)
ON CONFLICT (shim_version_id) DO NOTHING;

INSERT INTO public.shim_permissions (
  tenant_id, shim_name, access_class, min_role, paid_min_role, allow_anonymous, required_scopes, notes, updated_by
)
VALUES
  ('default', 'cloudflare-workers', 'open', 'free', 'paid', FALSE, ARRAY['mcp:tools'], 'Open built-in Cloudflare Workers AI & Workers API shim (OAuth required)', 'system')
ON CONFLICT (tenant_id, shim_name) DO NOTHING;
