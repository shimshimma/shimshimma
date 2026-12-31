-- migrations/20261230203500_add_cloudflare_workers_api_shim.sql
-- Add built-in Cloudflare Workers REST API shim (cloudflare-workers-api@1.0.0, aws_bridge) and default permission row.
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
  'cloudflare-workers-api@1.0.0',
  'default',
  'cloudflare-workers-api',
  '1.0.0',
  'sha256:960911273b8398dba6e3730bf4c275b454bab4fddbc13cf73f4240d6ae542528',
  'none',
  'published',
  $json${
  "schema_version": "2.0",
  "name": "cloudflare-workers-api",
  "version": "1.0.0",
  "runtime": "aws_bridge",
  "ai_policy": "none",
  "cost_class": "free",
  "approval_rule": "auto",
  "description": "Manage Cloudflare Workers via the Cloudflare REST API: verify tokens, list/inspect/deploy/delete scripts, manage workers.dev subdomains, worker secrets, cron triggers, and custom account API requests.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Checks that CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are configured. Call verify_token for a live Cloudflare API check."
  },
  "network": [
    "https://api.cloudflare.com"
  ],
  "secrets": [
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_ACCOUNT_ID"
  ],
  "aws_bridge": {
    "service": "cloudflare-workers-api"
  },
  "tasks": [
    {
      "name": "verify_token",
      "description": "Verify CLOUDFLARE_API_TOKEN and probe Workers subdomain access for CLOUDFLARE_ACCOUNT_ID without exposing credentials.",
      "when_to_use": "Use first to confirm the Cloudflare API token is active and authorized for the configured account.",
      "example_inputs": [],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {}
      },
      "output_schema": {
        "type": "object",
        "required": [
          "token_valid",
          "account_access_ok"
        ]
      }
    },
    {
      "name": "list_workers",
      "description": "List Cloudflare Workers scripts in the account with optional search and limit filters, plus workers.dev URLs when available.",
      "when_to_use": "Use to browse deployed Workers scripts before inspecting, updating, or deleting one.",
      "example_inputs": [
        {
          "name": "limit",
          "mode": "inline",
          "value": 50
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "search": {
            "type": "string",
            "maxLength": 128,
            "description": "Optional case-insensitive filter matched against worker script IDs."
          },
          "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 200,
            "default": 50,
            "description": "Maximum number of worker scripts to return (1 to 200, default: 50)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": [
          "workers",
          "count"
        ]
      }
    },
    {
      "name": "get_worker",
      "description": "Fetch a Cloudflare Worker's settings, workers.dev subdomain status, and optionally its source code.",
      "when_to_use": "Use to inspect an existing Worker script's configuration or retrieve its deployed code.",
      "example_inputs": [
        {
          "name": "script_name",
          "mode": "inline",
          "value": "hello-world"
        },
        {
          "name": "include_code",
          "mode": "inline",
          "value": true
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "script_name"
        ],
        "properties": {
          "script_name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 63,
            "description": "Cloudflare Worker script name (lowercase letters, digits, hyphens, or underscores)."
          },
          "include_code": {
            "type": "boolean",
            "default": true,
            "description": "Include the deployed Worker source code as an output artifact when true (default: true)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": [
          "script_name",
          "settings"
        ]
      }
    },
    {
      "name": "deploy_worker",
      "description": "Deploy or update a Cloudflare Worker script via multipart upload with compatibility settings, optional bindings, and workers.dev routing.",
      "when_to_use": "Use to publish a new Worker script or update an existing one on Cloudflare Workers.",
      "example_inputs": [
        {
          "name": "script_name",
          "mode": "inline",
          "value": "hello-world"
        },
        {
          "name": "code",
          "mode": "inline",
          "value": "export default { async fetch() { return new Response('Hello from Cloudflare Workers'); } };"
        },
        {
          "name": "module_format",
          "mode": "inline",
          "value": "esm"
        },
        {
          "name": "compatibility_date",
          "mode": "inline",
          "value": "2026-01-01"
        },
        {
          "name": "enable_subdomain",
          "mode": "inline",
          "value": true
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "script_name",
          "code"
        ],
        "properties": {
          "script_name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 63,
            "description": "Target Cloudflare Worker script name (lowercase letters, digits, hyphens, or underscores)."
          },
          "code": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200000,
            "description": "JavaScript Worker source code to deploy (1 to 200,000 characters)."
          },
          "main_module": {
            "type": "string",
            "minLength": 1,
            "maxLength": 120,
            "default": "worker.mjs",
            "description": "Entry module filename for ES module workers (default: 'worker.mjs')."
          },
          "module_format": {
            "type": "string",
            "enum": [
              "esm",
              "service_worker"
            ],
            "default": "esm",
            "description": "Worker format: 'esm' (default) or legacy 'service_worker'."
          },
          "compatibility_date": {
            "type": "string",
            "default": "2026-01-01",
            "description": "Cloudflare Workers compatibility date in YYYY-MM-DD format (default: '2026-01-01')."
          },
          "compatibility_flags": {
            "type": "array",
            "maxItems": 32,
            "items": {
              "type": "string"
            },
            "description": "Optional list of up to 32 Cloudflare compatibility flags (e.g. ['nodejs_compat'])."
          },
          "bindings": {
            "type": "array",
            "maxItems": 64,
            "items": {
              "type": "object"
            },
            "description": "Optional Worker bindings array (e.g. [{ type: 'plain_text', name: 'ENV', text: 'prod' }])."
          },
          "enable_subdomain": {
            "type": "boolean",
            "default": true,
            "description": "Enable the workers.dev subdomain route after deploying when true (default: true)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": [
          "script_name",
          "deployed"
        ]
      }
    },
    {
      "name": "delete_worker",
      "description": "Delete a Cloudflare Worker script from the account.",
      "when_to_use": "Use when removing a deployed Cloudflare Worker script that is no longer needed.",
      "example_inputs": [
        {
          "name": "script_name",
          "mode": "inline",
          "value": "hello-world"
        },
        {
          "name": "force",
          "mode": "inline",
          "value": false
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "script_name"
        ],
        "properties": {
          "script_name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 63,
            "description": "Cloudflare Worker script name to delete."
          },
          "force": {
            "type": "boolean",
            "default": false,
            "description": "Force deletion even when referenced by other resources (default: false)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": [
          "script_name",
          "deleted"
        ]
      }
    },
    {
      "name": "manage_subdomain",
      "description": "Inspect, enable, or disable the workers.dev route for a Cloudflare Worker script.",
      "when_to_use": "Use to check or toggle whether a Worker is publicly reachable on its workers.dev URL.",
      "example_inputs": [
        {
          "name": "script_name",
          "mode": "inline",
          "value": "hello-world"
        },
        {
          "name": "action",
          "mode": "inline",
          "value": "get"
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "script_name"
        ],
        "properties": {
          "script_name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 63,
            "description": "Cloudflare Worker script name."
          },
          "action": {
            "type": "string",
            "enum": [
              "get",
              "enable",
              "disable"
            ],
            "default": "get",
            "description": "Action to perform on the workers.dev route: 'get' (default), 'enable', or 'disable'."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": [
          "script_name",
          "action",
          "enabled"
        ]
      }
    },
    {
      "name": "manage_secrets",
      "description": "List, create/update, or delete encrypted secrets attached to a Cloudflare Worker script without logging secret values.",
      "when_to_use": "Use to inspect or manage runtime secret bindings on a specific Cloudflare Worker.",
      "example_inputs": [
        {
          "name": "script_name",
          "mode": "inline",
          "value": "hello-world"
        },
        {
          "name": "action",
          "mode": "inline",
          "value": "list"
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "script_name"
        ],
        "properties": {
          "script_name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 63,
            "description": "Cloudflare Worker script name."
          },
          "action": {
            "type": "string",
            "enum": [
              "list",
              "put",
              "delete"
            ],
            "default": "list",
            "description": "Secret operation: 'list' (default), 'put', or 'delete'."
          },
          "secret_name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 128,
            "description": "Secret binding name (required for 'put' and 'delete')."
          },
          "secret_value": {
            "type": "string",
            "maxLength": 5000,
            "description": "Secret value to store (required for 'put'; never logged or echoed back)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": [
          "script_name",
          "action"
        ]
      }
    },
    {
      "name": "manage_cron",
      "description": "Inspect or replace Cron Triggers configured for a Cloudflare Worker script.",
      "when_to_use": "Use to view or update scheduled cron expressions attached to a Cloudflare Worker.",
      "example_inputs": [
        {
          "name": "script_name",
          "mode": "inline",
          "value": "hello-world"
        },
        {
          "name": "action",
          "mode": "inline",
          "value": "get"
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "script_name"
        ],
        "properties": {
          "script_name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 63,
            "description": "Cloudflare Worker script name."
          },
          "action": {
            "type": "string",
            "enum": [
              "get",
              "set"
            ],
            "default": "get",
            "description": "Cron trigger operation: 'get' (default) or 'set'."
          },
          "crons": {
            "type": "array",
            "maxItems": 25,
            "items": {
              "type": "string"
            },
            "description": "List of cron expressions to replace triggers with when action is 'set' (e.g. ['*/5 * * * *'])."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": [
          "script_name",
          "action",
          "schedules"
        ]
      }
    },
    {
      "name": "api_request",
      "description": "Perform a custom authenticated Cloudflare v4 REST API request scoped to https://api.cloudflare.com/client/v4/.",
      "when_to_use": "Use for Cloudflare Workers, KV, R2, D1, or account endpoints not covered by the dedicated tasks.",
      "example_inputs": [
        {
          "name": "method",
          "mode": "inline",
          "value": "GET"
        },
        {
          "name": "path",
          "mode": "inline",
          "value": "/workers/scripts"
        }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "path"
        ],
        "properties": {
          "method": {
            "type": "string",
            "enum": [
              "GET",
              "POST",
              "PUT",
              "PATCH",
              "DELETE"
            ],
            "default": "GET",
            "description": "HTTP method to send (GET, POST, PUT, PATCH, or DELETE; default: GET)."
          },
          "path": {
            "type": "string",
            "minLength": 1,
            "maxLength": 500,
            "description": "Cloudflare v4 API path (e.g. '/workers/scripts', '/storage/kv/namespaces', or '/accounts/{account_id}/d1/database')."
          },
          "query": {
            "type": "object",
            "description": "Optional key-value query parameters appended to the request URL."
          },
          "body": {
            "type": "object",
            "description": "Optional JSON request body for POST, PUT, PATCH, or DELETE requests."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": [
          "method",
          "path",
          "status_code",
          "result"
        ]
      }
    }
  ]
}$json$::jsonb,
  '{}'::jsonb,
  now(),
  'builtin',
  FALSE,
  'sha256:960911273b8398dba6e3730bf4c275b454bab4fddbc13cf73f4240d6ae542528',
  1,
  'system',
  'unverified'
)
ON CONFLICT (shim_version_id) DO NOTHING;

INSERT INTO public.shim_permissions (
  tenant_id, shim_name, access_class, min_role, paid_min_role, allow_anonymous, required_scopes, notes, updated_by
)
VALUES
  ('default', 'cloudflare-workers-api', 'protected', 'protected', 'protected', FALSE, ARRAY['mcp:tools'], 'Protected built-in Cloudflare Workers REST API shim (requires protected/admin role)', 'system')
ON CONFLICT (tenant_id, shim_name) DO NOTHING;
