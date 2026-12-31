-- migrations/20261230184000_add_gemini_shim.sql
-- Add built-in Google Gemini API shim (gemini@1.0.0) and default permission row.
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
  'gemini@1.0.0',
  'default',
  'gemini',
  '1.0.0',
  'sha256:fea72059517f7b57e567068710db00343e92e620a0e8c7b14ce3a7f18fe49f04',
  'hosted_api',
  'published',
  $json${
  "schema_version": "2.0",
  "name": "gemini",
  "version": "1.0.0",
  "ai_policy": "hosted_api",
  "runtime": "aws_bridge",
  "cost_class": "low",
  "approval_rule": "auto",
  "description": "Talk directly to Google Gemini models via the Gemini API, compare up to 10 models side by side, list available models, and verify your API key.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Checks that GEMINI_API_KEY is configured."
  },
  "network": ["https://generativelanguage.googleapis.com"],
  "secrets": ["GEMINI_API_KEY"],
  "aws_bridge": {
    "service": "gemini"
  },
  "tasks": [
    {
      "name": "list_models",
      "description": "List available Google Gemini models with optional generation-only, search, and limit filters.",
      "when_to_use": "Use first to inspect exact Gemini model IDs before calling ask_model or compare_models.",
      "example_inputs": [
        { "name": "generate_only", "mode": "inline", "value": true },
        { "name": "limit", "mode": "inline", "value": 20 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "live": {
            "type": "boolean",
            "default": true,
            "description": "Fetch the live model list from the Gemini API (true, default) or use the built-in curated list (false)."
          },
          "generate_only": {
            "type": "boolean",
            "default": true,
            "description": "Only return models that support generateContent when true (default: true)."
          },
          "search": {
            "type": "string",
            "description": "Optional case-insensitive filter matched against model ID, name, or description."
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
      "description": "Send a prompt or multi-turn chat history to a Google Gemini model and return the reply, timing, and token counts.",
      "when_to_use": "Use when you want a direct response from a Gemini model such as gemini-2.5-flash or gemini-2.5-pro.",
      "example_inputs": [
        { "name": "model", "mode": "inline", "value": "gemini-2.5-flash" },
        { "name": "prompt", "mode": "inline", "value": "Give a concise 2-sentence overview of HTTP/3." },
        { "name": "max_tokens", "mode": "inline", "value": 512 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "model": {
            "type": "string",
            "default": "gemini-2.5-flash",
            "description": "Gemini model ID (e.g. 'gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite')."
          },
          "prompt": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64000,
            "description": "Single prompt text sent to Gemini (provide either 'prompt' or 'messages')."
          },
          "messages": {
            "type": "array",
            "description": "Optional chat messages array of { role: 'system'|'user'|'assistant'|'model', content: string }.",
            "items": {
              "type": "object",
              "required": ["role", "content"],
              "properties": {
                "role": { "type": "string", "enum": ["system", "user", "assistant", "model"] },
                "content": { "type": "string" }
              }
            }
          },
          "system": {
            "type": "string",
            "maxLength": 8000,
            "description": "Optional system instruction sent before the conversation."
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
            "maximum": 65536,
            "default": 1024,
            "description": "Maximum output tokens to generate (1 to 65,536, default: 1,024)."
          },
          "top_p": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "Optional nucleus sampling threshold from 0 to 1."
          },
          "response_mime_type": {
            "type": "string",
            "description": "Optional output MIME type (e.g. 'application/json' for structured JSON output)."
          },
          "google_search": {
            "type": "boolean",
            "default": false,
            "description": "Enable Google Search grounding when true (default: false)."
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
      "description": "Run the same prompt across up to 10 Google Gemini models in parallel and return replies, latency, and token usage.",
      "when_to_use": "Use to compare speed, tone, and quality across multiple Gemini models side by side.",
      "example_inputs": [
        { "name": "models", "mode": "inline", "value": ["gemini-2.5-flash", "gemini-2.5-flash-lite"] },
        { "name": "prompt", "mode": "inline", "value": "List 3 practical benefits of database indexes." },
        { "name": "max_tokens", "mode": "inline", "value": 512 }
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
            "description": "List of 1 to 10 Gemini model IDs to compare in parallel."
          },
          "prompt": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64000,
            "description": "Shared prompt sent to every selected Gemini model."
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
            "maximum": 65536,
            "default": 1024,
            "description": "Maximum output tokens per model (1 to 65,536, default: 1,024)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["results", "succeeded_count", "failed_count", "base_url"]
      }
    },
    {
      "name": "key_status",
      "description": "Verify GEMINI_API_KEY by listing a small sample of models without spending generation tokens or exposing the key.",
      "when_to_use": "Use to confirm GEMINI_API_KEY is configured and accepted by the Gemini API.",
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
  'sha256:fea72059517f7b57e567068710db00343e92e620a0e8c7b14ce3a7f18fe49f04',
  1,
  'system',
  'unverified'
)
ON CONFLICT (shim_version_id) DO NOTHING;

INSERT INTO public.shim_permissions (
  tenant_id, shim_name, access_class, min_role, paid_min_role, allow_anonymous, required_scopes, notes, updated_by
)
VALUES
  ('default', 'gemini', 'open', 'free', 'paid', FALSE, ARRAY['mcp:tools'], 'Open built-in Gemini API shim (OAuth required)', 'system')
ON CONFLICT (tenant_id, shim_name) DO NOTHING;
