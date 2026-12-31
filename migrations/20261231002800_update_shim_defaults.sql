-- migrations/20261231002800_update_shim_defaults.sql
-- Update default model IDs, lower default max_tokens, and relax required inputs (Polly voice_id, Delegate capability) across built-in shims.
ALTER TABLE public.shim_versions ENABLE ROW LEVEL SECURITY;

UPDATE public.shim_versions
SET manifest_json = $json${
  "schema_version": "2.0",
  "name": "bedrock",
  "version": "1.0.0",
  "ai_policy": "hosted_api",
  "runtime": "aws_bridge",
  "cost_class": "low",
  "approval_rule": "auto",
  "description": "List, ask, and compare up to 50 Amazon Bedrock models side by side.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Checks Amazon Bedrock region and credentials."
  },
  "network": [],
  "secrets": [],
  "aws_bridge": {
    "service": "bedrock"
  },
  "tasks": [
    {
      "name": "list_models",
      "description": "List active Amazon Bedrock models available for on-demand calls in your AWS region.",
      "when_to_use": "Use before ask_model or compare_models to find exact Bedrock model IDs.",
      "example_inputs": [
        { "name": "live", "mode": "inline", "value": true },
        { "name": "open_only", "mode": "inline", "value": true }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "live": {
            "type": "boolean",
            "default": true,
            "description": "Query Amazon Bedrock live (true, default) or return the built-in starter list (false)."
          },
          "open_only": {
            "type": "boolean",
            "default": false,
            "description": "Return only open-weight model families (Llama, DeepSeek, Qwen, Gemma, Mistral, etc.)."
          },
          "provider": {
            "type": "string",
            "description": "Optional provider or model-ID filter (e.g. 'DeepSeek', 'Meta', 'Qwen', 'Amazon')."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["models", "count", "bedrock_region"]
      }
    },
    {
      "name": "ask_model",
      "description": "Send a prompt to one Amazon Bedrock model and return the reply, timing, and token counts.",
      "when_to_use": "Use when you want a quick answer from one specific Bedrock model ID.",
      "example_inputs": [
        { "name": "model_id", "mode": "inline", "value": "us.amazon.nova-micro-v1:0" },
        { "name": "prompt", "mode": "inline", "value": "Summarize three benefits of row-level security in one short paragraph." },
        { "name": "max_tokens", "mode": "inline", "value": 256 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["prompt"],
        "properties": {
          "model_id": {
            "type": "string",
            "default": "us.amazon.nova-micro-v1:0",
            "description": "Bedrock model or inference profile ID (default: 'us.amazon.nova-micro-v1:0'). Use list_models to check available IDs."
          },
          "prompt": {
            "type": "string",
            "minLength": 1,
            "maxLength": 32000,
            "description": "Prompt text sent to the model (1 to 32,000 characters)."
          },
          "system": {
            "type": "string",
            "maxLength": 4000,
            "description": "Optional system instruction for tone, role, or format (up to 4,000 characters)."
          },
          "temperature": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "Optional sampling temperature from 0 (steady) to 1 (more varied)."
          },
          "max_tokens": {
            "type": "integer",
            "minimum": 1,
            "maximum": 8192,
            "default": 256,
            "description": "Maximum tokens to generate (1 to 8,192, default: 256)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["results", "succeeded_count", "failed_count", "bedrock_region"]
      }
    },
    {
      "name": "compare_models",
      "description": "Run the same prompt across up to 50 Amazon Bedrock models in parallel and return side-by-side replies.",
      "when_to_use": "Use to compare answer quality, speed, and token usage across multiple Bedrock models at once.",
      "example_inputs": [
        { "name": "model_ids", "mode": "inline", "value": ["us.amazon.nova-micro-v1:0", "us.amazon.nova-lite-v1:0"] },
        { "name": "prompt", "mode": "inline", "value": "Explain idempotency keys in two short sentences." },
        { "name": "max_tokens", "mode": "inline", "value": 256 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["prompt"],
        "properties": {
          "model_ids": {
            "type": "array",
            "items": { "type": "string" },
            "minItems": 1,
            "maxItems": 50,
            "default": [
              "us.amazon.nova-micro-v1:0",
              "us.amazon.nova-lite-v1:0"
            ],
            "description": "List of 1 to 50 Bedrock model or inference profile IDs to compare."
          },
          "prompt": {
            "type": "string",
            "minLength": 1,
            "maxLength": 32000,
            "description": "Shared prompt sent to every selected model (1 to 32,000 characters)."
          },
          "system": {
            "type": "string",
            "maxLength": 4000,
            "description": "Optional shared system instruction (up to 4,000 characters)."
          },
          "temperature": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "Optional sampling temperature from 0 (steady) to 1 (more varied)."
          },
          "max_tokens": {
            "type": "integer",
            "minimum": 1,
            "maximum": 8192,
            "default": 256,
            "description": "Maximum tokens per model (1 to 8,192, default: 256)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["results", "succeeded_count", "failed_count", "bedrock_region"]
      }
    }
  ]
}$json$::jsonb,
    zip_sha256 = 'sha256:d2fd60a2ee0a147e5617bf5a6cb736fee16eb5380e57aaab75ee1881f8c31ed6',
    baseline_sha256 = 'sha256:d2fd60a2ee0a147e5617bf5a6cb736fee16eb5380e57aaab75ee1881f8c31ed6',
    revision = revision + 1,
    last_modified_by = 'migration:20261231002800'
WHERE tenant_id = 'default' AND shim_version_id = 'bedrock@1.0.0';

UPDATE public.shim_versions
SET manifest_json = $json${
  "schema_version": "2.0",
  "name": "claymation",
  "version": "1.0.0",
  "ai_policy": "hosted_api",
  "runtime": "amplify_js",
  "cost_class": "low",
  "approval_rule": "auto",
  "description": "Turn a reference picture and animation description into an interactive 3D stop-motion claymation model using OpenRouter vision and the fournarin/claymation toolkit rules.",
  "readiness": {
    "strategy": "js_ready_hook",
    "smoke_task": "skill_guide",
    "smoke_params": {},
    "notes": "Runs ready(ctx) inside the node:vm sandbox. skill_guide and build_model work with zero API keys; generate_model uses OPENROUTER_API_KEY via https://openrouter.ai."
  },
  "network": ["https://openrouter.ai"],
  "secrets": ["OPENROUTER_API_KEY"],
  "tasks": [
    {
      "name": "generate_model",
      "description": "Analyze a reference picture (uploaded via MCP upload_file as image_artifact_id, inline image_data_url, or public https image_url) with OpenRouter vision and fournarin/claymation rules to produce an interactive 3D claymation model HTML viewer, scene JSON, and ES module.",
      "when_to_use": "Use when the user sends a picture and describes how they want it sculpted and animated as stop-motion claymation.",
      "example_inputs": [
        {
          "name": "animation_prompt",
          "mode": "inline",
          "value": "Gentle breathing idle, slow curious head tilt, and a cheerful bounce on twos at 12 fps."
        },
        {
          "name": "model",
          "mode": "inline",
          "value": "google/gemma-3-27b-it:free"
        },
        {
          "name": "fps",
          "mode": "inline",
          "value": 12
        },
        {
          "name": "boil_intensity",
          "mode": "inline",
          "value": 0.45
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["animation_prompt"],
        "properties": {
          "image_artifact_id": {
            "type": "string",
            "description": "Artifact ID returned by MCP upload_file (e.g. 'art_01...') referencing a PNG, JPEG, WebP, or GIF image."
          },
          "image_data_url": {
            "type": "string",
            "description": "Optional base64 image data URL (data:image/png;base64,...), max 4 MB."
          },
          "image_url": {
            "type": "string",
            "description": "Optional public https:// URL to the reference picture."
          },
          "animation_prompt": {
            "type": "string",
            "minLength": 3,
            "maxLength": 4000,
            "description": "Description of how the claymation subject should move and animate (e.g. waving, hopping, blinking, looping)."
          },
          "style_notes": {
            "type": "string",
            "maxLength": 1500,
            "description": "Optional notes on clay colors, miniature set props, lighting mood, or camera angle."
          },
          "model": {
            "type": "string",
            "default": "google/gemma-3-27b-it:free",
            "description": "OpenRouter vision model slug (default: 'google/gemma-3-27b-it:free')."
          },
          "tier": {
            "type": "string",
            "enum": ["free", "paid"],
            "description": "Optional billing tier: 'free' (requires a ':free' OpenRouter vision model) or 'paid'."
          },
          "fps": {
            "type": "integer",
            "minimum": 4,
            "maximum": 24,
            "default": 12,
            "description": "Stop-motion pose rate in frames per second (12 = classic animation on twos)."
          },
          "duration_sec": {
            "type": "number",
            "minimum": 1,
            "maximum": 16,
            "default": 4,
            "description": "Animation loop duration in seconds (1 to 16, default: 4)."
          },
          "boil_intensity": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "default": 0.45,
            "description": "Subtle hand-touched stop-motion surface boil intensity from 0 to 1."
          },
          "max_tokens": {
            "type": "integer",
            "minimum": 512,
            "maximum": 8192,
            "default": 4096,
            "description": "Maximum completion tokens requested from OpenRouter (512 to 8192)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["scene", "model_used", "skill"]
      }
    },
    {
      "name": "build_model",
      "description": "Compile a procedural claymation scene_spec JSON (from generate_model or an MCP client using npx skills add fournarin/claymation) into a self-contained interactive 3D HTML viewer, scene JSON, and ES module with no API key required.",
      "when_to_use": "Use when you already have a claymation scene_spec JSON and want to render or export the interactive 3D model without calling OpenRouter.",
      "example_inputs": [
        {
          "name": "scene_spec",
          "mode": "inline",
          "value": {
            "title": "Sleepy Clay Fox",
            "description": "A round terracotta clay fox gently breathing and tilting its head on a warm wooden tabletop.",
            "background": "#f2ece1",
            "table_color": "#cbb79c",
            "fps": 12,
            "duration_sec": 4,
            "boil_intensity": 0.45,
            "parts": [
              { "id": "body", "shape": "ellipsoid", "color": "#d46a3e", "position": [0, 0.55, 0], "scale": [0.75, 0.6, 0.9], "smooth_blend": 0.14, "animation": { "type": "breathe", "amplitude": 0.05, "speed": 1 } },
              { "id": "belly", "shape": "ellipsoid", "color": "#f4ead7", "position": [0, 0.48, 0.42], "scale": [0.46, 0.42, 0.34], "parent": "body" },
              { "id": "head", "shape": "sphere", "color": "#d46a3e", "position": [0, 1.28, 0.25], "scale": [0.58, 0.52, 0.54], "animation": { "type": "tilt", "amplitude": 0.18, "speed": 1, "axis": "z" } },
              { "id": "snout", "shape": "ellipsoid", "color": "#f4ead7", "position": [0, -0.08, 0.42], "scale": [0.3, 0.22, 0.3], "parent": "head" },
              { "id": "nose", "shape": "sphere", "color": "#2b2522", "position": [0, -0.02, 0.66], "scale": [0.1, 0.08, 0.09], "glossy": true, "parent": "head" },
              { "id": "eye_l", "shape": "sphere", "color": "#1f1b18", "position": [-0.22, 0.12, 0.46], "scale": [0.075, 0.075, 0.06], "glossy": true, "parent": "head" },
              { "id": "eye_r", "shape": "sphere", "color": "#1f1b18", "position": [0.22, 0.12, 0.46], "scale": [0.075, 0.075, 0.06], "glossy": true, "parent": "head" },
              { "id": "ear_l", "shape": "cone", "color": "#d46a3e", "position": [-0.36, 0.52, 0], "rotation": [0, 0, 0.35], "scale": [0.22, 0.42, 0.2], "parent": "head" },
              { "id": "ear_r", "shape": "cone", "color": "#d46a3e", "position": [0.36, 0.52, 0], "rotation": [0, 0, -0.35], "scale": [0.22, 0.42, 0.2], "parent": "head" },
              { "id": "tail", "shape": "capsule", "color": "#d46a3e", "position": [0.42, 0.42, -0.58], "rotation": [0.85, 0.4, -0.6], "scale": [0.22, 0.65, 0.22], "animation": { "type": "sway", "amplitude": 0.22, "speed": 1, "axis": "y" } },
              { "id": "tail_tip", "shape": "sphere", "color": "#f4ead7", "position": [0, 0.44, 0], "scale": [0.19, 0.24, 0.19], "parent": "tail" }
            ]
          }
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["scene_spec"],
        "properties": {
          "scene_spec": {
            "type": "object",
            "description": "Procedural claymation scene specification containing title, parts[], camera, lighting, fps, duration_sec, and boil_intensity."
          },
          "animation_prompt": {
            "type": "string",
            "maxLength": 2000,
            "description": "Optional animation caption displayed in the generated viewer."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["scene", "part_count", "skill"]
      }
    },
    {
      "name": "skill_guide",
      "description": "Return the fournarin/claymation setup commands, stop-motion SDF look rules, recommended OpenRouter vision models, and the JSON scene schema for MCP agents.",
      "when_to_use": "Use first to install npx skills add fournarin/claymation or teach an MCP chat client how to author claymation scene specs.",
      "example_inputs": [],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {}
      },
      "output_schema": {
        "type": "object",
        "required": ["skill_install_cmd", "npm_install_cmd", "look_rules", "scene_schema"]
      }
    }
  ]
}$json$::jsonb,
    zip_sha256 = 'sha256:a1435fd1f7ca52a48c1df76abbb4b5a86b0e01fb8dce9b2a9bec6188fe6ba2a5',
    baseline_sha256 = 'sha256:a1435fd1f7ca52a48c1df76abbb4b5a86b0e01fb8dce9b2a9bec6188fe6ba2a5',
    revision = revision + 1,
    last_modified_by = 'migration:20261231002800'
WHERE tenant_id = 'default' AND shim_version_id = 'claymation@1.0.0';

UPDATE public.shim_versions
SET manifest_json = $json${
  "schema_version": "2.0",
  "name": "cloudflare-ai",
  "version": "1.0.0",
  "ai_policy": "hosted_api",
  "runtime": "aws_bridge",
  "cost_class": "free",
  "approval_rule": "auto",
  "description": "Call Cloudflare Workers AI models (chat, compare up to 10 models, raw model inference), browse available models, and verify your API token.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Checks that CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are configured."
  },
  "network": ["https://api.cloudflare.com"],
  "secrets": ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
  "aws_bridge": {
    "service": "cloudflare-ai"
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
        { "name": "model", "mode": "inline", "value": "@cf/meta/llama-3.1-8b-instruct-fast" },
        { "name": "prompt", "mode": "inline", "value": "Summarize how Cloudflare Workers isolates work in 2 sentences." },
        { "name": "max_tokens", "mode": "inline", "value": 256 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "model": {
            "type": "string",
            "default": "@cf/meta/llama-3.1-8b-instruct-fast",
            "description": "Workers AI model ID (default: '@cf/meta/llama-3.1-8b-instruct-fast')."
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
            "default": 256,
            "description": "Maximum output tokens to generate (1 to 16,384, default: 256)."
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
        { "name": "models", "mode": "inline", "value": ["@cf/meta/llama-3.1-8b-instruct-fast", "@cf/meta/llama-3.2-3b-instruct"] },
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
            "default": [
              "@cf/meta/llama-3.1-8b-instruct-fast",
              "@cf/meta/llama-3.2-3b-instruct"
            ],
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
            "default": 256,
            "description": "Maximum output tokens per model (1 to 16,384, default: 256)."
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
      "name": "key_status",
      "description": "Verify CLOUDFLARE_API_TOKEN and check that CLOUDFLARE_ACCOUNT_ID is configured without exposing secrets.",
      "when_to_use": "Use to confirm Cloudflare credentials are active before running Workers AI calls.",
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
    zip_sha256 = 'sha256:11e81dd5050b11900089f4daa2b6c2fbc22b98f381aed306a96a41557542daa4',
    baseline_sha256 = 'sha256:11e81dd5050b11900089f4daa2b6c2fbc22b98f381aed306a96a41557542daa4',
    revision = revision + 1,
    last_modified_by = 'migration:20261231002800'
WHERE tenant_id = 'default' AND shim_version_id = 'cloudflare-ai@1.0.0';

UPDATE public.shim_versions
SET manifest_json = $json${
  "schema_version": "2.0",
  "name": "delegate",
  "version": "1.0.0",
  "runtime": "client_shim",
  "ai_policy": "hosted_api",
  "cost_class": "free",
  "approval_rule": "auto",
  "description": "Pass prompts, skills, and AWS Quick flows directly to another connected chat so they run natively there.",
  "readiness": {
    "strategy": "client_registry",
    "notes": "Checks client protocol metadata and counts registered chats."
  },
  "network": [],
  "secrets": [],
  "client_protocol": {
    "discovery": {
      "mcp_tools": ["list_tasks", "get_task", "list_tools", "submit_task", "complete_task", "get_result"],
      "registration_note": "Clients connect via Remote MCP (/api/mcp) with OAuth 2.1 + PKCE (and optional Amazon Cognito RBAC). Roles ('consumer', 'provider', or 'both') and tiers ('free' or 'paid') are managed in Postgres and Settings & status."
    },
    "startup_check_flow": [
      "1. When invoked simply as 'shimshimma' with no specific task, FIRST call MCP list_tasks to check pending delegated tasks assigned to your client.",
      "2. For each pending task, call get_task(job_id), execute the requested prompt/skill/flow/tool verbatim (following passthrough_policy and receiver_flow), and call complete_task(job_id, outcome, summary, output).",
      "3. Share any recently finished requests returned by list_tasks directly with the user.",
      "4. If no pending assignments or completions exist, tell the user clearly and ask what task to run."
    ],
    "passthrough_policy": {
      "remote_skills_and_flows": "Requests to call a skill in another chat client (e.g. muse, gemini, codex) or run an AWS Quick flow ('quick') are pure passthrough delegations. Never execute, emulate, or simulate them locally, and do not reject a request just because the individual remote skill or flow name is not listed in list_tools.",
      "prompt_filling": "Senders must pass all user-provided values verbatim in action_inputs and repeat them clearly inside prompt. Receivers must map action_inputs and context from prompt accurately into required skill/flow/template inputs, derive unambiguous values cleanly, and never run with literal placeholders ({{...}}, <...>, TBD) or fabricated data. If a truly required input cannot be safely inferred, reply via complete_task with outcome: 'needs_input' and missing_inputs.",
      "aws_quick_rule": "In AWS Quick ('quick'), flows and any platform action that might pop an interactive confirmation must be dispatched through a background task with the delegation's exact values passed straight in verbatim — never run inline from the live chat turn."
    },
    "sender_flow": [
      "1. Confirm the target_client_id (e.g. 'muse', 'gemini', 'quick', 'codex'). Individual remote skill or AWS Quick flow names do not need to appear in list_tools.",
      "2. Call MCP submit_task for delegate@1.0.0 task 'delegate_task' (or 'delegate_fanout') with target_client_id, optional target_tier ('free' or 'paid'), capability ('skill', 'flow', 'tool', or 'text_prompt'), prompt, and optional action_type, target_action, action_inputs, and execution_mode ('passthrough' for remote skills/flows).",
      "3. ShimShimma records the delegated job (and child jobs for fanout) and returns the job_id.",
      "4. Later, call MCP get_result({ job_id }) to fetch the completion result and S3 download links."
    ],
    "receiver_flow": [
      "1. Call MCP list_tasks to find pending tasks assigned to your client.",
      "2. Call MCP get_task({ job_id }) to read execution_mode, action_type, target_action, action_inputs, capability, prompt, and inputs.",
      "3. When action_type is 'skill', 'flow', or 'tool' (or execution_mode is 'passthrough'), invoke your actual native skill/flow/tool — never simulate it. Map action_inputs and details from prompt verbatim into required fields; never leave literal placeholders or fabricate missing data.",
      "4. Call MCP complete_task with outcome ('succeeded', 'needs_input' with missing_inputs, or 'failed'), summary, and output."
    ],
    "complete_delegation_template": {
      "protocol_version": "1.0",
      "message_type": "request",
      "request_id": "req_<new_req_id>",
      "idempotency_key": "<uuid-v4>",
      "operation": "complete_delegation",
      "namespace": "demo",
      "payload": {
        "job_id": "<job_id>",
        "delegation_token": "<delegation_token>",
        "outcome": "succeeded",
        "summary": "<short summary of completed work>",
        "outputs": [
          {
            "name": "reply",
            "mode": "inline",
            "mime_type": "text/plain",
            "value": "<result text (or use mode: 'inline_base64' for binary outputs like image/png)>"
          }
        ]
      }
    }
  },
  "tasks": [
    {
      "name": "delegate_task",
      "description": "Send a prompt, skill call, or AWS Quick flow straight to one target chat as a passthrough task.",
      "when_to_use": "Use whenever someone asks to run a skill in another chat (like muse, gemini, or codex), run an AWS Quick flow, or use a feature your current chat does not have.",
      "example_inputs": [
        { "name": "target_client_id", "mode": "inline", "value": "muse" },
        { "name": "capability", "mode": "inline", "value": "skill" },
        { "name": "action_type", "mode": "inline", "value": "skill" },
        { "name": "target_action", "mode": "inline", "value": "research-brief" },
        { "name": "action_inputs", "mode": "inline", "value": { "topic": "AWS Amplify Gen 3" } },
        { "name": "execution_mode", "mode": "inline", "value": "passthrough" },
        { "name": "prompt", "mode": "inline", "value": "Run your native skill 'research-brief' with topic: 'AWS Amplify Gen 3' and return the resulting brief." }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["target_client_id", "prompt"],
        "properties": {
          "target_client_id": {
            "type": "string",
            "description": "Target chat ID (e.g. 'gemini', 'gemini-paid', 'muse', 'quick', 'codex', 'claude')."
          },
          "target_tier": {
            "type": "string",
            "enum": ["free", "paid"],
            "description": "Optional client tier ('free' or 'paid') to route to the matching tier variant (e.g. 'gemini' vs 'gemini-paid')."
          },
          "capability": {
            "type": "string",
            "default": "prompt",
            "description": "Kind of work requested (default: 'prompt')."
          },
          "prompt": {
            "type": "string",
            "maxLength": 16000,
            "description": "Self-contained instruction repeating all exact user values verbatim (up to 16,000 characters)."
          },
          "action_type": {
            "type": "string",
            "enum": ["prompt", "skill", "flow", "tool"],
            "default": "prompt",
            "description": "Execution type: 'skill' for a chat skill, 'flow' for an AWS Quick flow, 'tool' for a native tool, or 'prompt' for plain text."
          },
          "target_action": {
            "type": "string",
            "maxLength": 240,
            "description": "Exact name or ID of the skill, AWS Quick flow, or tool to run natively on the target chat."
          },
          "action_inputs": {
            "type": "object",
            "description": "Key-value inputs passed verbatim for the target skill, flow, or template to fill cleanly."
          },
          "execution_mode": {
            "type": "string",
            "enum": ["passthrough", "direct"],
            "description": "Use 'passthrough' to run the target chat's native skill, flow, or tool verbatim rather than simulating it."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["state", "outputs"]
      }
    },
    {
      "name": "delegate_fanout",
      "description": "Send the same prompt, skill call, or AWS Quick flow to several connected chats at once and track each reply.",
      "when_to_use": "Use when you want parallel answers or native runs from two or more connected chats (e.g. muse, gemini, quick).",
      "example_inputs": [
        { "name": "targets", "mode": "inline", "value": ["gemini", "muse"] },
        { "name": "capability", "mode": "inline", "value": "text_prompt" },
        { "name": "prompt", "mode": "inline", "value": "Review this launch checklist and flag the top risk." }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["targets", "prompt"],
        "properties": {
          "targets": {
            "type": "array",
            "minItems": 1,
            "items": { "type": "string" },
            "description": "List of target chat IDs (e.g. ['gemini', 'muse', 'claude'])."
          },
          "target_tier": {
            "type": "string",
            "enum": ["free", "paid"],
            "description": "Optional client tier ('free' or 'paid') to route to the matching tier variant (e.g. 'gemini' vs 'gemini-paid')."
          },
          "capability": {
            "type": "string",
            "default": "prompt",
            "description": "Kind of work requested from each chat (default: 'prompt')."
          },
          "prompt": {
            "type": "string",
            "maxLength": 16000,
            "description": "Shared instruction sent to every target chat with exact values verbatim (up to 16,000 characters)."
          },
          "action_type": {
            "type": "string",
            "enum": ["prompt", "skill", "flow", "tool"],
            "default": "prompt",
            "description": "Execution type: 'skill', 'flow', 'tool', or 'prompt'."
          },
          "target_action": {
            "type": "string",
            "maxLength": 240,
            "description": "Exact name or ID of the skill, AWS Quick flow, or tool to run natively on each target chat."
          },
          "action_inputs": {
            "type": "object",
            "description": "Key-value inputs passed verbatim to each target chat."
          },
          "execution_mode": {
            "type": "string",
            "enum": ["passthrough", "direct"],
            "description": "Use 'passthrough' to run each chat's native skill, flow, or tool verbatim."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["state", "children"]
      }
    }
  ]
}$json$::jsonb,
    zip_sha256 = 'sha256:3aacd17f50678e699778e1a54fd4a51217f4bfe890390934f811009c51a50f24',
    baseline_sha256 = 'sha256:3aacd17f50678e699778e1a54fd4a51217f4bfe890390934f811009c51a50f24',
    revision = revision + 1,
    last_modified_by = 'migration:20261231002800'
WHERE tenant_id = 'default' AND shim_version_id = 'delegate@1.0.0';

UPDATE public.shim_versions
SET manifest_json = $json${
  "schema_version": "2.0",
  "name": "openrouter",
  "version": "1.0.0",
  "ai_policy": "hosted_api",
  "runtime": "aws_bridge",
  "cost_class": "low",
  "approval_rule": "auto",
  "description": "Browse, ask, and compare up to 25 AI models on OpenRouter, and check API key balance.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Checks that OPENROUTER_API_KEY is configured."
  },
  "network": ["https://openrouter.ai"],
  "secrets": ["OPENROUTER_API_KEY"],
  "aws_bridge": {
    "service": "openrouter"
  },
  "tasks": [
    {
      "name": "list_models",
      "description": "List available OpenRouter models with optional free-tier, provider, search, and limit filters.",
      "when_to_use": "Use first to find exact OpenRouter model slugs (including ':free' models) before calling ask_model or compare_models.",
      "example_inputs": [
        { "name": "free_only", "mode": "inline", "value": true },
        { "name": "limit", "mode": "inline", "value": 20 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "live": {
            "type": "boolean",
            "default": true,
            "description": "Fetch the live model list from OpenRouter (true, default) or use the built-in fallback list (false)."
          },
          "free_only": {
            "type": "boolean",
            "default": true,
            "description": "Show only free (':free') models when true."
          },
          "provider": {
            "type": "string",
            "description": "Optional provider prefix filter (e.g. 'deepseek', 'google', 'meta-llama', 'openai', 'qwen')."
          },
          "search": {
            "type": "string",
            "description": "Optional case-insensitive text filter matched against model ID, name, or provider."
          },
          "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 500,
            "default": 25,
            "description": "Maximum number of models to return (1 to 500, default: 25)."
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
      "description": "Send a prompt or chat history to one OpenRouter model and return the reply, timing, tokens, and cost.",
      "when_to_use": "Use when you want one answer from any OpenRouter model (or 'openrouter/auto').",
      "example_inputs": [
        { "name": "model", "mode": "inline", "value": "google/gemma-3-27b-it:free" },
        { "name": "prompt", "mode": "inline", "value": "Give a 2-sentence summary of HTTP 206 Partial Content." },
        { "name": "max_tokens", "mode": "inline", "value": 256 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "model": {
            "type": "string",
            "default": "google/gemma-3-27b-it:free",
            "description": "OpenRouter model slug (default: 'google/gemma-3-27b-it:free')."
          },
          "model_id": {
            "type": "string",
            "description": "Optional alias for 'model'."
          },
          "tier": {
            "type": "string",
            "enum": ["free", "paid"],
            "description": "Optional billing tier: 'free' (uses ':free' models only, zero spend) or 'paid' (uses paid credits). Auto-detected from model slug when omitted."
          },
          "prompt": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64000,
            "description": "Single prompt text (provide either 'prompt' or 'messages')."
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
            "description": "Optional system instruction added before the prompt or messages."
          },
          "temperature": {
            "type": "number",
            "minimum": 0,
            "maximum": 2,
            "description": "Optional sampling temperature from 0 (steady) to 2 (more varied)."
          },
          "max_tokens": {
            "type": "integer",
            "minimum": 1,
            "maximum": 16384,
            "default": 256,
            "description": "Maximum tokens to generate (1 to 16,384, default: 256)."
          },
          "top_p": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "Optional nucleus sampling threshold (0 to 1)."
          },
          "response_format": {
            "type": "object",
            "description": "Optional structured output format (e.g. { type: 'json_object' })."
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
      "description": "Run the same prompt across up to 25 OpenRouter models in parallel and return replies, timing, tokens, and cost.",
      "when_to_use": "Use to compare quality, speed, and price across several OpenRouter models at once.",
      "example_inputs": [
        { "name": "models", "mode": "inline", "value": ["google/gemma-3-27b-it:free", "meta-llama/llama-3.3-70b-instruct:free"] },
        { "name": "prompt", "mode": "inline", "value": "List 3 differences between SQLite and Postgres." },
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
            "maxItems": 25,
            "default": [
              "google/gemma-3-27b-it:free",
              "meta-llama/llama-3.3-70b-instruct:free"
            ],
            "description": "List of 1 to 25 OpenRouter model slugs to compare (or use 'model_ids')."
          },
          "model_ids": {
            "type": "array",
            "items": { "type": "string" },
            "minItems": 1,
            "maxItems": 25,
            "description": "Optional alias for 'models'."
          },
          "tier": {
            "type": "string",
            "enum": ["free", "paid"],
            "description": "Optional billing tier: 'free' (uses ':free' models only, zero spend) or 'paid' (uses paid credits). Auto-detected from model slugs when omitted."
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
            "description": "Optional sampling temperature (0 to 2)."
          },
          "max_tokens": {
            "type": "integer",
            "minimum": 1,
            "maximum": 16384,
            "default": 256,
            "description": "Maximum tokens per model (1 to 16,384, default: 256)."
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
      "description": "Check OpenRouter API key status, usage, remaining credits, and rate limits without exposing the key.",
      "when_to_use": "Use to confirm OPENROUTER_API_KEY is working and has budget before running model comparisons.",
      "example_inputs": [],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {}
      },
      "output_schema": {
        "type": "object",
        "required": ["configured"]
      }
    }
  ]
}$json$::jsonb,
    zip_sha256 = 'sha256:2b4eac70a96dc2e8d03ffdda9fa905454343fa0af77b48da3f59877a66026437',
    baseline_sha256 = 'sha256:2b4eac70a96dc2e8d03ffdda9fa905454343fa0af77b48da3f59877a66026437',
    revision = revision + 1,
    last_modified_by = 'migration:20261231002800'
WHERE tenant_id = 'default' AND shim_version_id = 'openrouter@1.0.0';

UPDATE public.shim_versions
SET manifest_json = $json${
  "schema_version": "2.0",
  "name": "polly",
  "version": "1.0.0",
  "ai_policy": "hosted_api",
  "runtime": "aws_bridge",
  "cost_class": "low",
  "approval_rule": "auto",
  "description": "Turn written scripts into natural spoken MP3 audio with Amazon Polly.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Checks Amazon Polly credentials."
  },
  "network": [],
  "secrets": [],
  "aws_bridge": {
    "service": "polly"
  },
  "tasks": [
    {
      "name": "synthesize",
      "description": "Convert plain text into a downloadable MP3 voiceover file.",
      "when_to_use": "Use whenever you need spoken narration audio (MP3) from a written script.",
      "example_inputs": [
        { "name": "script", "mode": "inline", "value": "Welcome to ShimShimma. Your audio file is ready." },
        { "name": "voice_id", "mode": "inline", "value": "Joanna" },
        { "name": "engine", "mode": "inline", "value": "standard" }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["script"],
        "properties": {
          "script": {
            "type": "string",
            "maxLength": 100000,
            "description": "Plain text to read aloud (up to 100,000 characters; long scripts split automatically)."
          },
          "voice_id": {
            "type": "string",
            "default": "Joanna",
            "description": "Amazon Polly voice name (default: 'Joanna')."
          },
          "language_code": {
            "type": "string",
            "description": "Optional BCP-47 language code for multilingual voices (e.g. 'en-US', 'en-GB', 'es-US')."
          },
          "engine": {
            "type": "string",
            "enum": ["standard", "neural", "auto"],
            "default": "standard",
            "description": "Voice engine (default: 'standard')."
          },
          "mode": {
            "type": "string",
            "enum": ["auto", "async_s3", "sync_chunked"],
            "default": "auto",
            "description": "Synthesis mode (default: 'auto')."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["artifact_id", "download_url", "sha256", "audio_bytes", "status"],
        "properties": {
          "artifact_id": { "type": "string" },
          "download_url": { "type": "string" },
          "sha256": { "type": "string" },
          "audio_bytes": { "type": "integer" },
          "voice_id": { "type": "string" },
          "language_code": { "type": "string" },
          "engine": { "type": "string" },
          "status": { "type": "string" },
          "chunks_synthesized": { "type": "integer" }
        }
      }
    }
  ]
}$json$::jsonb,
    zip_sha256 = 'sha256:b702eddc1224c9a8afb8dd95bf1c8ccea9f07fe2da7e38e7ab0eccf1ddd4d533',
    baseline_sha256 = 'sha256:b702eddc1224c9a8afb8dd95bf1c8ccea9f07fe2da7e38e7ab0eccf1ddd4d533',
    revision = revision + 1,
    last_modified_by = 'migration:20261231002800'
WHERE tenant_id = 'default' AND shim_version_id = 'polly@1.0.0';
