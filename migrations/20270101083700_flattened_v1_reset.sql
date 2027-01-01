-- One-shot clean reset plus flattened v1 schema/seed replay.
-- Applied migration files remain immutable; this consolidates their complete SQL
-- history and all previously pending changes into one production migration.
-- It clears application rows in public when the schema already exists, then
-- rebuilds all baseline tables and seeds. On a fresh database the reset is skipped.
DO $$
BEGIN
  IF to_regclass('public.shim_versions') IS NOT NULL THEN
    TRUNCATE TABLE
      public.artifact_blobs,
      public.artifacts,
      public.client_profiles,
      public.idempotency_responses,
      public.jobs,
      public.kb_documents,
      public.oauth_clients,
      public.oauth_principals,
      public.oauth_settings,
      public.shim_bundles,
      public.shim_permissions,
      public.shim_revisions,
      public.shim_versions
    CASCADE;
  END IF;
END $$;

-- Restore pre-v1-compatible columns and checks before replaying the historic
-- seed SQL against an already-upgraded database. The later migration entries
-- below then remove them again and leave the final schema shape.
DO $$
BEGIN
  IF to_regclass('public.shim_permissions') IS NOT NULL THEN
    ALTER TABLE public.shim_permissions
      ADD COLUMN IF NOT EXISTS paid_min_role TEXT NOT NULL DEFAULT 'paid';
    ALTER TABLE public.shim_permissions
      DROP CONSTRAINT IF EXISTS shim_permissions_min_role_check;
    ALTER TABLE public.shim_permissions
      ADD CONSTRAINT shim_permissions_min_role_check
      CHECK (min_role IN ('anonymous', 'viewer', 'free', 'paid', 'protected', 'admin'));
  END IF;
  IF to_regclass('public.oauth_principals') IS NOT NULL THEN
    ALTER TABLE public.oauth_principals
      DROP CONSTRAINT IF EXISTS oauth_principals_role_check;
    ALTER TABLE public.oauth_principals
      ADD CONSTRAINT oauth_principals_role_check
      CHECK (role IN ('anonymous', 'viewer', 'free', 'paid', 'protected', 'admin'));
  END IF;
  IF to_regclass('public.oauth_clients') IS NOT NULL THEN
    ALTER TABLE public.oauth_clients
      DROP CONSTRAINT IF EXISTS oauth_clients_max_role_check;
    ALTER TABLE public.oauth_clients
      ADD CONSTRAINT oauth_clients_max_role_check
      CHECK (max_role IN ('viewer', 'free', 'paid', 'protected', 'admin'));
  END IF;
  IF to_regclass('public.oauth_settings') IS NOT NULL THEN
    ALTER TABLE public.oauth_settings
      ADD COLUMN IF NOT EXISTS default_client_id TEXT NOT NULL DEFAULT 'mcp';
  END IF;
END $$;

-- Flattened source: 20261227000000_init_shimshimma.sql
-- migrations/20261227000000_init_shimshimma.sql
-- Flattened ShimShimma v1.0.0 baseline schema for AWS Amplify Gen 3 Postgres (8 active v2.0 shims).
-- 14 active tables with Row-Level Security (RLS), zero legacy Google Drive / plans /
-- worker / approval-override / health-check tables or columns.
-- Cognito handles authentication; shim access and OAuth settings/permissions are controlled
-- directly at the database level via shim_permissions, oauth_principals, oauth_clients, and oauth_settings.

-- 1. Core tables
CREATE TABLE IF NOT EXISTS public.client_profiles (
  tenant_id TEXT NOT NULL DEFAULT 'default',
  client_id TEXT NOT NULL,
  allowed_namespaces TEXT[] NOT NULL DEFAULT ARRAY['demo'],
  verified_capabilities TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  probe_results_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_probed_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, client_id)
);

CREATE TABLE IF NOT EXISTS public.shim_versions (
  shim_version_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  shim_name TEXT NOT NULL,
  version TEXT NOT NULL,
  zip_sha256 TEXT NOT NULL,
  ai_policy TEXT NOT NULL CHECK (ai_policy IN ('none', 'hosted_api', 'local_model')),
  status TEXT NOT NULL CHECK (status IN ('pending_review', 'building', 'published', 'unpublished', 'rejected', 'revoked')),
  manifest_json JSONB NOT NULL,
  permission_diff_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  s3_bundle_key TEXT,
  published_at TIMESTAMPTZ,
  origin TEXT NOT NULL DEFAULT 'builtin' CHECK (origin IN ('builtin', 'custom')),
  is_customized BOOLEAN NOT NULL DEFAULT FALSE,
  baseline_sha256 TEXT,
  revision INT NOT NULL DEFAULT 1,
  last_modified_by TEXT,
  last_diff_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  modified_at TIMESTAMPTZ,
  unpublished_at TIMESTAMPTZ,
  readiness_status TEXT NOT NULL DEFAULT 'unverified',
  readiness_report_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  readiness_checked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.shim_bundles (
  shim_version_id TEXT PRIMARY KEY REFERENCES public.shim_versions(shim_version_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  entrypoint TEXT NOT NULL DEFAULT 'index.mjs',
  source_code TEXT NOT NULL,
  uploaded_by TEXT NOT NULL DEFAULT 'user',
  s3_backup_key TEXT,
  provisioning_status TEXT NOT NULL DEFAULT 'ready',
  provisioning_log TEXT,
  provisioned_by TEXT,
  provisioned_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.shim_revisions (
  revision_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  shim_version_id TEXT NOT NULL REFERENCES public.shim_versions(shim_version_id) ON DELETE CASCADE,
  revision INT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'unpublish', 'republish', 'revoke', 'rollback')),
  sha256 TEXT NOT NULL,
  manifest_json JSONB NOT NULL,
  entrypoint TEXT,
  source_code TEXT,
  diff_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  changed_by TEXT NOT NULL DEFAULT 'system',
  reason TEXT,
  s3_backup_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.jobs (
  job_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  parent_job_id TEXT REFERENCES public.jobs(job_id),
  request_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  target_client_id TEXT,
  namespace TEXT NOT NULL,
  shim_version_id TEXT NOT NULL REFERENCES public.shim_versions(shim_version_id),
  task_name TEXT NOT NULL,
  runtime TEXT NOT NULL CHECK (runtime IN ('aws_bridge', 'client_shim', 'amplify_js')),
  ai_policy TEXT NOT NULL,
  attestation TEXT NOT NULL DEFAULT 'bridge_verified'
    CHECK (attestation IN ('bridge_verified', 'client_delegated')),
  state TEXT NOT NULL
    CHECK (state IN ('queued', 'held', 'delegated', 'leased', 'running', 'succeeded', 'failed', 'expired')),
  attempt_count INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 3,
  delegation_token TEXT,
  spend_entry_id TEXT,
  s3_backup_key TEXT,
  input_json JSONB NOT NULL,
  result_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.artifacts (
  artifact_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  namespace TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  s3_key TEXT NOT NULL,
  s3_backup_key TEXT,
  mime_type TEXT NOT NULL,
  byte_size BIGINT NOT NULL,
  retention_class TEXT NOT NULL CHECK (retention_class IN ('scratch', 'keep', 'pinned')),
  attestation TEXT NOT NULL,
  source_job_id TEXT REFERENCES public.jobs(job_id),
  derived_from TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.artifact_blobs (
  artifact_id TEXT PRIMARY KEY REFERENCES public.artifacts(artifact_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  content_type TEXT NOT NULL,
  data_base64 TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.kb_documents (
  doc_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  namespace TEXT NOT NULL DEFAULT 'default',
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  s3_backup_key TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, namespace, slug)
);

CREATE TABLE IF NOT EXISTS public.spend_ledger (
  entry_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  job_id TEXT REFERENCES public.jobs(job_id),
  shim_name TEXT NOT NULL,
  amount_usd NUMERIC(10,4) NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'refunded')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.idempotency_responses (
  tenant_id TEXT NOT NULL DEFAULT 'default',
  idempotency_key TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, idempotency_key)
);

-- Database-level shim access & OAuth/Cognito permissions
CREATE TABLE IF NOT EXISTS public.shim_permissions (
  tenant_id TEXT NOT NULL DEFAULT 'default',
  shim_name TEXT NOT NULL,
  access_class TEXT NOT NULL DEFAULT 'open' CHECK (access_class IN ('open', 'protected', 'disabled')),
  min_role TEXT NOT NULL DEFAULT 'free' CHECK (min_role IN ('anonymous', 'viewer', 'free', 'paid', 'protected', 'admin')),
  paid_min_role TEXT NOT NULL DEFAULT 'paid' CHECK (paid_min_role IN ('anonymous', 'viewer', 'free', 'paid', 'protected', 'admin')),
  allow_anonymous BOOLEAN NOT NULL DEFAULT FALSE,
  required_scopes TEXT[] NOT NULL DEFAULT ARRAY['mcp:tools'],
  notes TEXT,
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, shim_name)
);

CREATE TABLE IF NOT EXISTS public.oauth_principals (
  principal_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  match_type TEXT NOT NULL CHECK (match_type IN ('email', 'sub', 'group', 'default', 'anonymous')),
  match_value TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('anonymous', 'viewer', 'free', 'paid', 'protected', 'admin')),
  can_upload BOOLEAN NOT NULL DEFAULT FALSE,
  can_delegate BOOLEAN NOT NULL DEFAULT FALSE,
  allowed_shims TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  denied_shims TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  allowed_scopes TEXT[] NOT NULL DEFAULT ARRAY['mcp:tools'],
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  notes TEXT,
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, match_type, match_value)
);

CREATE TABLE IF NOT EXISTS public.oauth_clients (
  client_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  client_name TEXT NOT NULL,
  redirect_uris TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  allowed_scopes TEXT[] NOT NULL DEFAULT ARRAY['mcp:tools'],
  max_role TEXT NOT NULL DEFAULT 'admin' CHECK (max_role IN ('viewer', 'free', 'paid', 'protected', 'admin')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.oauth_settings (
  tenant_id TEXT PRIMARY KEY DEFAULT 'default',
  allowed_redirect_origins TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  scopes_supported TEXT[] NOT NULL DEFAULT ARRAY['mcp:tools'],
  default_client_id TEXT NOT NULL DEFAULT 'mcp',
  access_token_ttl_sec INT NOT NULL DEFAULT 86400 CHECK (access_token_ttl_sec BETWEEN 300 AND 604800),
  refresh_token_ttl_sec INT NOT NULL DEFAULT 2592000 CHECK (refresh_token_ttl_sec BETWEEN 3600 AND 7776000),
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Indexes
CREATE UNIQUE INDEX IF NOT EXISTS idx_shim_revisions_ver_rev
  ON public.shim_revisions (shim_version_id, revision);
CREATE INDEX IF NOT EXISTS idx_shim_revisions_tenant_ver
  ON public.shim_revisions (tenant_id, shim_version_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_client_namespace
  ON public.jobs (client_id, namespace);
CREATE INDEX IF NOT EXISTS idx_jobs_state_created
  ON public.jobs (tenant_id, state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_delegation_token
  ON public.jobs (delegation_token) WHERE delegation_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_target_client_id
  ON public.jobs (target_client_id) WHERE target_client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_parent_job_id
  ON public.jobs (parent_job_id) WHERE parent_job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_artifacts_namespace
  ON public.artifacts (namespace);
CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_job_s3_key_unique
  ON public.artifacts (source_job_id, s3_key) WHERE source_job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kb_documents_fts
  ON public.kb_documents USING GIN (to_tsvector('english', title || ' ' || content));
CREATE INDEX IF NOT EXISTS idx_kb_documents_ns_updated
  ON public.kb_documents (tenant_id, namespace, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_oauth_principals_tenant_match
  ON public.oauth_principals (tenant_id, match_type, match_value);
CREATE INDEX IF NOT EXISTS idx_oauth_clients_tenant_enabled
  ON public.oauth_clients (tenant_id, enabled);

-- 3. Row-Level Security (enabled on all 14 public tables; server uses privileged connection)
ALTER TABLE public.client_profiles       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shim_versions         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shim_bundles          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shim_revisions        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.jobs                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.artifacts             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.artifact_blobs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kb_documents          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.spend_ledger          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idempotency_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shim_permissions      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_principals      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_clients         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_settings        ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS shim_versions_read ON public.shim_versions;
CREATE POLICY shim_versions_read ON public.shim_versions
  FOR SELECT USING (status = 'published');

DROP POLICY IF EXISTS shim_revisions_read ON public.shim_revisions;
CREATE POLICY shim_revisions_read ON public.shim_revisions
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.shim_versions sv
      WHERE sv.shim_version_id = shim_revisions.shim_version_id
        AND sv.status = 'published'
    )
  );

DROP POLICY IF EXISTS shim_permissions_read ON public.shim_permissions;
CREATE POLICY shim_permissions_read ON public.shim_permissions
  FOR SELECT USING (TRUE);

-- 4. Built-in v2.0 shim seeds (8 active shims, sourced directly from shims/*/shim.json)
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
VALUES
  (
    'amplify-knowledge-base@1.0.0',
    'default',
    'amplify-knowledge-base',
    '1.0.0',
    'sha256:0ed20ed2a7e43e30085df1f3d1091b6ad6fd42ffeec9395be06c42afd57858dd',
    'hosted_api',
    'published',
    $json${
  "schema_version": "2.0",
  "name": "amplify-knowledge-base",
  "version": "1.0.0",
  "runtime": "aws_bridge",
  "ai_policy": "hosted_api",
  "cost_class": "low",
  "approval_rule": "auto",
  "description": "Save, search, read, list, and delete Markdown knowledge-base documents in your shared Amplify knowledge base.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Checks database connectivity and optional S3 backup status."
  },
  "network": [],
  "secrets": [],
  "aws_bridge": {
    "service": "kb"
  },
  "tasks": [
    {
      "name": "write_kb",
      "description": "Save a new Markdown knowledge-base document or update an existing one by slug, making it searchable across connected chats.",
      "when_to_use": "Use to save specs, decisions, reference docs, or notes that other chats should find later with query_kb.",
      "example_inputs": [
        { "name": "slug", "mode": "inline", "value": "project-overview" },
        { "name": "title", "mode": "inline", "value": "Project Overview" },
        { "name": "content", "mode": "inline", "value": "Key decisions and open questions for this week." },
        { "name": "tags", "mode": "inline", "value": ["kb", "planning"] }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["title", "content"],
        "properties": {
          "slug": {
            "type": "string",
            "maxLength": 96,
            "description": "Optional URL-safe note ID (generated from the title if omitted); reusing a slug updates that note."
          },
          "title": {
            "type": "string",
            "minLength": 1,
            "maxLength": 240,
            "description": "Note title (1 to 240 characters)."
          },
          "content": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100000,
            "description": "Markdown body text indexed for full-text search (up to 100,000 characters)."
          },
          "tags": {
            "type": "array",
            "items": { "type": "string" },
            "maxItems": 20,
            "description": "Optional list of up to 20 short tags for filtering."
          },
          "metadata": {
            "type": "object",
            "description": "Optional extra JSON metadata stored with the note."
          },
          "corpus_dir": {
            "type": "string",
            "description": "Legacy optional label kept for compatibility; ignored."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["slug", "title", "sha256", "byte_size", "version"]
      }
    },
    {
      "name": "query_kb",
      "description": "Search the Amplify knowledge base with full-text search and return the best matching excerpts.",
      "when_to_use": "Use to look up stored knowledge-base entries or facts by keyword or topic.",
      "example_inputs": [
        { "name": "query", "mode": "inline", "value": "launch checklist decisions" },
        { "name": "top_k", "mode": "inline", "value": 5 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["query"],
        "properties": {
          "query": {
            "type": "string",
            "minLength": 1,
            "maxLength": 1000,
            "description": "Search phrase or keywords (1 to 1,000 characters)."
          },
          "top_k": {
            "type": "integer",
            "minimum": 1,
            "maximum": 25,
            "default": 5,
            "description": "Maximum number of matching excerpts to return (1 to 25, default: 5)."
          },
          "tags": {
            "type": "array",
            "items": { "type": "string" },
            "maxItems": 20,
            "description": "Optional tag filter to match notes carrying at least one listed tag."
          },
          "all_namespaces": {
            "type": "boolean",
            "default": false,
            "description": "Search across all namespaces instead of only the current one (default: false)."
          },
          "knowledge_base_id": {
            "type": "string",
            "description": "Legacy optional identifier kept for compatibility."
          },
          "corpus_dir": {
            "type": "string",
            "description": "Legacy optional label kept for compatibility."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["chunks"]
      }
    },
    {
      "name": "get_kb",
      "description": "Fetch the full Markdown content and metadata of one knowledge-base document by slug.",
      "when_to_use": "Use when you already have a document slug from list_kb or query_kb and need the full text.",
      "example_inputs": [
        { "name": "slug", "mode": "inline", "value": "project-overview" }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["slug"],
        "properties": {
          "slug": {
            "type": "string",
            "minLength": 1,
            "maxLength": 96,
            "description": "Exact note slug from write_kb, list_kb, or query_kb."
          },
          "corpus_dir": {
            "type": "string",
            "description": "Legacy optional label kept for compatibility."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["slug", "title", "content", "sha256"]
      }
    },
    {
      "name": "list_kb",
      "description": "List knowledge-base document titles and slugs, optionally filtered by a tag.",
      "when_to_use": "Use to see what entries exist in the knowledge base without running a search query.",
      "example_inputs": [
        { "name": "limit", "mode": "inline", "value": 20 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "tag": {
            "type": "string",
            "maxLength": 64,
            "description": "Optional tag filter (e.g. 'planning')."
          },
          "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 100,
            "default": 50,
            "description": "Maximum number of notes to return (1 to 100, default: 50)."
          },
          "corpus_dir": {
            "type": "string",
            "description": "Legacy optional label kept for compatibility."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["documents"]
      }
    },
    {
      "name": "delete_kb",
      "description": "Remove a knowledge-base document from active search results by slug.",
      "when_to_use": "Use to clean up an outdated or duplicate knowledge-base entry.",
      "example_inputs": [
        { "name": "slug", "mode": "inline", "value": "old-draft" }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["slug"],
        "properties": {
          "slug": {
            "type": "string",
            "minLength": 1,
            "maxLength": 96,
            "description": "Exact slug of the note to delete."
          },
          "corpus_dir": {
            "type": "string",
            "description": "Legacy optional label kept for compatibility."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["slug", "deleted"]
      }
    }
  ]
}$json$::jsonb,
    '{}'::jsonb,
    now(),
    'builtin',
    FALSE,
    'sha256:0ed20ed2a7e43e30085df1f3d1091b6ad6fd42ffeec9395be06c42afd57858dd',
    1,
    'system',
    'unverified'
  ),
  (
    'bedrock@1.0.0',
    'default',
    'bedrock',
    '1.0.0',
    'sha256:474532d13cf0924d6f30bb259e2119f73ed7ba97350a5ed14941356789252224',
    'hosted_api',
    'published',
    $json${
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
            "default": 512,
            "description": "Maximum tokens to generate (1 to 8,192, default: 512)."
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
            "default": 512,
            "description": "Maximum tokens per model (1 to 8,192, default: 512)."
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
    '{}'::jsonb,
    now(),
    'builtin',
    FALSE,
    'sha256:474532d13cf0924d6f30bb259e2119f73ed7ba97350a5ed14941356789252224',
    1,
    'system',
    'unverified'
  ),
  (
    'claymation@1.0.0',
    'default',
    'claymation',
    '1.0.0',
    'sha256:97360d6107f87fed0b1d31c0546b58f9f203c799703252af7a937db66b2cca79',
    'hosted_api',
    'published',
    $json${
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
          "value": "google/gemini-2.5-flash"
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
            "default": "google/gemini-2.5-flash",
            "description": "OpenRouter vision model slug (e.g. 'google/gemini-2.5-flash', 'openai/gpt-4o-mini', or a ':free' vision model)."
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
    '{}'::jsonb,
    now(),
    'builtin',
    FALSE,
    'sha256:97360d6107f87fed0b1d31c0546b58f9f203c799703252af7a937db66b2cca79',
    1,
    'system',
    'ready'
  ),
  (
    'delegate@1.0.0',
    'default',
    'delegate',
    '1.0.0',
    'sha256:9bef2f30514160c859ac131454005e3e7be4882b3d9f5e1afb212c075952b8fa',
    'hosted_api',
    'published',
    $json${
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
        "required": ["target_client_id", "capability", "prompt"],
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
            "description": "Kind of work requested (e.g. 'skill', 'flow', 'tool', 'text_prompt', 'image_generation', 'code')."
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
        "required": ["targets", "capability", "prompt"],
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
            "description": "Kind of work requested from each chat (e.g. 'skill', 'flow', 'tool', 'text_prompt', 'image_generation', 'code')."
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
    '{}'::jsonb,
    now(),
    'builtin',
    FALSE,
    'sha256:9bef2f30514160c859ac131454005e3e7be4882b3d9f5e1afb212c075952b8fa',
    1,
    'system',
    'unverified'
  ),
  (
    'openrouter@1.0.0',
    'default',
    'openrouter',
    '1.0.0',
    'sha256:57ebd179df7673b2441bfd32ff0d6550d315cd4b4480260a19f4f5ce052b2897',
    'hosted_api',
    'published',
    $json${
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
            "default": false,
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
      "description": "Send a prompt or chat history to one OpenRouter model and return the reply, timing, tokens, and cost.",
      "when_to_use": "Use when you want one answer from any OpenRouter model (or 'openrouter/auto').",
      "example_inputs": [
        { "name": "model", "mode": "inline", "value": "openrouter/auto" },
        { "name": "prompt", "mode": "inline", "value": "Give a 2-sentence summary of HTTP 206 Partial Content." },
        { "name": "max_tokens", "mode": "inline", "value": 256 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "model": {
            "type": "string",
            "default": "openrouter/auto",
            "description": "OpenRouter model slug (e.g. 'deepseek/deepseek-chat-v3-0324', 'google/gemma-3-27b-it:free', default: 'openrouter/auto')."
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
            "default": 512,
            "description": "Maximum tokens to generate (1 to 16,384, default: 512)."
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
            "default": 512,
            "description": "Maximum tokens per model (1 to 16,384, default: 512)."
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
    '{}'::jsonb,
    now(),
    'builtin',
    FALSE,
    'sha256:57ebd179df7673b2441bfd32ff0d6550d315cd4b4480260a19f4f5ce052b2897',
    1,
    'system',
    'unverified'
  ),
  (
    'playwright@1.0.0',
    'default',
    'playwright',
    '1.0.0',
    'sha256:fac239db691b1401e898ce8c8b09ac7707e2fa6eb035dfde404f0245dd7eaa5a',
    'none',
    'published',
    $json${
  "schema_version": "2.0",
  "name": "playwright",
  "version": "1.0.0",
  "runtime": "aws_bridge",
  "ai_policy": "none",
  "cost_class": "free",
  "approval_rule": "auto",
  "description": "Open a webpage or run a Playwright script in headless Chromium and record playable MP4/WebM video plus a screenshot.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Launches headless Chromium and reports browser version and video encoder status."
  },
  "network": [],
  "secrets": [],
  "aws_bridge": {
    "service": "playwright"
  },
  "tasks": [
    {
      "name": "record_script",
      "description": "Run a sandboxed Playwright script and return the recorded video (.mp4/.webm), optional final screenshot (.png), and logs.",
      "when_to_use": "Use for custom multi-step browser actions (clicks, typing, waits) recorded to video.",
      "example_inputs": [
        { "name": "script", "mode": "inline", "value": "await page.goto('https://example.com', { waitUntil: 'domcontentloaded' }); log(await page.title()); await sleep(800);" },
        { "name": "format", "mode": "inline", "value": "auto" },
        { "name": "fps", "mode": "inline", "value": 12 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["script"],
        "properties": {
          "script": {
            "type": "string",
            "minLength": 1,
            "maxLength": 50000,
            "description": "Async JavaScript body with globals: page, params, log(...args), and sleep(ms). Private and local URLs are blocked."
          },
          "url": {
            "type": "string",
            "maxLength": 2048,
            "description": "Optional public HTTP/HTTPS URL to open before your script runs."
          },
          "params": {
            "type": "object",
            "description": "Optional JSON object passed into your script as `params`."
          },
          "viewport_width": {
            "type": "integer",
            "minimum": 320,
            "maximum": 1920,
            "default": 1280,
            "description": "Browser viewport width in pixels (320 to 1,920, default: 1280)."
          },
          "viewport_height": {
            "type": "integer",
            "minimum": 240,
            "maximum": 1080,
            "default": 720,
            "description": "Browser viewport height in pixels (240 to 1,080, default: 720)."
          },
          "fps": {
            "type": "integer",
            "minimum": 1,
            "maximum": 30,
            "default": 12,
            "description": "Target video frame rate (1 to 30, default: 12)."
          },
          "format": {
            "type": "string",
            "enum": ["auto", "mp4", "webm"],
            "default": "auto",
            "description": "Video format: 'auto' (prefers MP4, falls back to WebM), 'mp4', or 'webm'."
          },
          "timeout_ms": {
            "type": "integer",
            "minimum": 3000,
            "maximum": 45000,
            "default": 35000,
            "description": "Maximum run time in milliseconds (3,000 to 45,000, default: 35,000)."
          },
          "show_actions": {
            "type": "boolean",
            "default": false,
            "description": "Show subtle click and cursor highlights in the video (default: false)."
          },
          "capture_final_screenshot": {
            "type": "boolean",
            "default": true,
            "description": "Save a final PNG screenshot alongside the video (default: true)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["artifact_id", "download_url", "mime_type", "sha256", "encoder", "browser_version"]
      }
    },
    {
      "name": "record_url",
      "description": "Record a guided walkthrough of a public URL with optional wait, scroll, and click/fill/press steps.",
      "when_to_use": "Use for quick page captures or click-through demos without writing Playwright code.",
      "example_inputs": [
        { "name": "url", "mode": "inline", "value": "https://example.com" },
        { "name": "wait_ms", "mode": "inline", "value": 1200 },
        { "name": "scroll_to_bottom", "mode": "inline", "value": true }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["url"],
        "properties": {
          "url": {
            "type": "string",
            "minLength": 1,
            "maxLength": 2048,
            "description": "Public HTTP or HTTPS URL to record (private and local addresses are blocked)."
          },
          "wait_ms": {
            "type": "integer",
            "minimum": 0,
            "maximum": 10000,
            "default": 1500,
            "description": "Milliseconds to pause after load (0 to 10,000, default: 1,500)."
          },
          "scroll_to_bottom": {
            "type": "boolean",
            "default": false,
            "description": "Smoothly scroll down the page during the recording (default: false)."
          },
          "steps": {
            "type": "array",
            "maxItems": 20,
            "description": "Optional list of up to 20 simple steps (click, fill, press, wait, scroll)."
          },
          "viewport_width": {
            "type": "integer",
            "minimum": 320,
            "maximum": 1920,
            "default": 1280,
            "description": "Browser viewport width in pixels (320 to 1,920, default: 1280)."
          },
          "viewport_height": {
            "type": "integer",
            "minimum": 240,
            "maximum": 1080,
            "default": 720,
            "description": "Browser viewport height in pixels (240 to 1,080, default: 720)."
          },
          "fps": {
            "type": "integer",
            "minimum": 1,
            "maximum": 30,
            "default": 12,
            "description": "Target video frame rate (1 to 30, default: 12)."
          },
          "format": {
            "type": "string",
            "enum": ["auto", "mp4", "webm"],
            "default": "auto",
            "description": "Video format: 'auto' (default), 'mp4', or 'webm'."
          },
          "timeout_ms": {
            "type": "integer",
            "minimum": 3000,
            "maximum": 45000,
            "default": 35000,
            "description": "Maximum run time in milliseconds (3,000 to 45,000, default: 35,000)."
          },
          "show_actions": {
            "type": "boolean",
            "default": false,
            "description": "Show cursor and click highlights in the video (default: false)."
          },
          "capture_final_screenshot": {
            "type": "boolean",
            "default": true,
            "description": "Save a final PNG screenshot alongside the video (default: true)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["artifact_id", "download_url", "mime_type", "sha256", "encoder", "browser_version"]
      }
    },
    {
      "name": "browser_info",
      "description": "Check headless Chromium status and report its version, platform, launch time, and video encoder.",
      "when_to_use": "Use as a quick check to see which browser binary and video encoder are available.",
      "example_inputs": [],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {}
      },
      "output_schema": {
        "type": "object",
        "required": ["ok", "executable_path_source", "arch", "platform", "encoder_hint"]
      }
    }
  ]
}$json$::jsonb,
    '{}'::jsonb,
    now(),
    'builtin',
    FALSE,
    'sha256:fac239db691b1401e898ce8c8b09ac7707e2fa6eb035dfde404f0245dd7eaa5a',
    1,
    'system',
    'unverified'
  ),
  (
    'polly@1.0.0',
    'default',
    'polly',
    '1.0.0',
    'sha256:a9250f51d19cd9c223c2a163a956a4c7173be51220b7c0cbf92d6cd8022e0d92',
    'hosted_api',
    'published',
    $json${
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
        { "name": "engine", "mode": "inline", "value": "auto" }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["script", "voice_id"],
        "properties": {
          "script": {
            "type": "string",
            "maxLength": 100000,
            "description": "Plain text to read aloud (up to 100,000 characters; long scripts split automatically)."
          },
          "voice_id": {
            "type": "string",
            "description": "Amazon Polly voice name (e.g. 'Joanna', 'Matthew', 'Amy', 'Brian', 'Ruth', 'Lupe')."
          },
          "language_code": {
            "type": "string",
            "description": "Optional BCP-47 language code for multilingual voices (e.g. 'en-US', 'en-GB', 'es-US')."
          },
          "engine": {
            "type": "string",
            "enum": ["auto", "neural", "standard"],
            "description": "Voice engine: 'auto' (tries neural, falls back to standard), 'neural', or 'standard'."
          },
          "mode": {
            "type": "string",
            "enum": ["auto", "async_s3", "sync_chunked"],
            "description": "Synthesis mode: 'auto' (recommended), 'sync_chunked', or 'async_s3'."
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
    '{}'::jsonb,
    now(),
    'builtin',
    FALSE,
    'sha256:a9250f51d19cd9c223c2a163a956a4c7173be51220b7c0cbf92d6cd8022e0d92',
    1,
    'system',
    'unverified'
  ),
  (
    'youtube-upload@1.0.0',
    'default',
    'youtube-upload',
    '1.0.0',
    'sha256:256b14182b8715382b350e01773bd8102ed79cfdb055e6fb5b1b2929b28856e9',
    'none',
    'published',
    $json${
  "schema_version": "2.0",
  "name": "youtube-upload",
  "version": "1.0.0",
  "ai_policy": "none",
  "runtime": "aws_bridge",
  "cost_class": "free",
  "approval_rule": "auto",
  "description": "Check your YouTube channel, list recent videos, upload new videos, and edit titles, descriptions, or visibility.",
  "readiness": {
    "strategy": "bridge_probe",
    "notes": "Checks YouTube OAuth credentials (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN)."
  },
  "network": [],
  "secrets": [],
  "aws_bridge": {
    "service": "youtube"
  },
  "tasks": [
    {
      "name": "channel_info",
      "description": "Show details for the linked YouTube channel (name, handle, subscriber, video, and view counts).",
      "when_to_use": "Use to confirm which YouTube channel is connected before uploading.",
      "example_inputs": [],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {}
      },
      "output_schema": {
        "type": "object",
        "required": ["has_channel"]
      }
    },
    {
      "name": "list_videos",
      "description": "List recent videos on the linked YouTube channel.",
      "when_to_use": "Use to look up existing video IDs or confirm a new upload is live.",
      "example_inputs": [
        { "name": "max_results", "mode": "inline", "value": 10 }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "max_results": {
            "type": "integer",
            "minimum": 1,
            "maximum": 50,
            "default": 10,
            "description": "Maximum number of recent videos to return (1 to 50, default: 10)."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["videos"]
      }
    },
    {
      "name": "upload_video",
      "description": "Upload a video from a saved artifact, an S3 upload key, or small inline base64 data.",
      "when_to_use": "Use to upload or dry-run check a video; defaults to private visibility and supports dry_run=true.",
      "example_inputs": [
        { "name": "title", "mode": "inline", "value": "Demo Upload" },
        { "name": "description", "mode": "inline", "value": "Uploaded with ShimShimma." },
        { "name": "s3_key", "mode": "inline", "value": "uploads/demo/claude/demo.mp4" },
        { "name": "privacy_status", "mode": "inline", "value": "private" },
        { "name": "dry_run", "mode": "inline", "value": true }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["title"],
        "properties": {
          "title": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100,
            "description": "Video title (1 to 100 characters)."
          },
          "description": {
            "type": "string",
            "maxLength": 5000,
            "default": "",
            "description": "Description shown under the video (up to 5,000 characters)."
          },
          "tags": {
            "type": "array",
            "items": { "type": "string" },
            "maxItems": 30,
            "description": "Optional list of up to 30 tags."
          },
          "privacy_status": {
            "type": "string",
            "enum": ["private", "unlisted", "public"],
            "default": "private",
            "description": "Who can watch the video (default: 'private')."
          },
          "category_id": {
            "type": "string",
            "default": "22",
            "description": "YouTube category ID (default: '22' People & Blogs; '28' Science & Tech)."
          },
          "made_for_kids": {
            "type": "boolean",
            "default": false,
            "description": "Whether the video is made for kids under COPPA (default: false)."
          },
          "artifact_id": {
            "type": "string",
            "description": "Saved artifact ID (e.g. 'art_01...') from MCP upload_file or a previous job such as playwright."
          },
          "s3_key": {
            "type": "string",
            "maxLength": 512,
            "description": "Staged S3 object key returned by MCP upload_file (e.g. 'uploads/demo/claude/upl_.../video.mp4')."
          },
          "video_base64": {
            "type": "string",
            "maxLength": 20000000,
            "description": "Small inline base64 video (<15 MB). Prefer upload_file (s3_key) or artifact_id for larger files."
          },
          "content_type": {
            "type": "string",
            "default": "video/mp4",
            "description": "Video MIME type (default: 'video/mp4'; also supports 'video/webm')."
          },
          "dry_run": {
            "type": "boolean",
            "default": false,
            "description": "Validate the video file and details without actually uploading."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["dry_run", "sha256", "byte_size"]
      }
    },
    {
      "name": "update_video",
      "description": "Edit the title, description, tags, category, or visibility of an existing YouTube video.",
      "when_to_use": "Use after uploading to publish a private video or update its details.",
      "example_inputs": [
        { "name": "video_id", "mode": "inline", "value": "dQw4w9WgXcQ" },
        { "name": "privacy_status", "mode": "inline", "value": "unlisted" }
      ],
      "input_schema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["video_id"],
        "properties": {
          "video_id": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "description": "YouTube video ID from upload_video or list_videos."
          },
          "title": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100,
            "description": "Optional new title (1 to 100 characters)."
          },
          "description": {
            "type": "string",
            "maxLength": 5000,
            "description": "Optional new description (up to 5,000 characters)."
          },
          "tags": {
            "type": "array",
            "items": { "type": "string" },
            "maxItems": 30,
            "description": "Optional replacement tags (up to 30)."
          },
          "privacy_status": {
            "type": "string",
            "enum": ["private", "unlisted", "public"],
            "description": "Optional new visibility level."
          },
          "category_id": {
            "type": "string",
            "description": "Optional new YouTube category ID (e.g. '22' or '28')."
          }
        }
      },
      "output_schema": {
        "type": "object",
        "required": ["video_id", "watch_url"]
      }
    }
  ]
}$json$::jsonb,
    '{}'::jsonb,
    now(),
    'builtin',
    FALSE,
    'sha256:256b14182b8715382b350e01773bd8102ed79cfdb055e6fb5b1b2929b28856e9',
    1,
    'system',
    'unverified'
  )
ON CONFLICT (shim_version_id) DO NOTHING;

INSERT INTO public.shim_bundles (
  shim_version_id, tenant_id, entrypoint, source_code, uploaded_by, provisioning_status
)
VALUES (
  'claymation@1.0.0',
  'default',
  'index.mjs',
  $mjs$const SKILL_REPO = "fournarin/claymation";
const SKILL_INSTALL_CMD = "npx skills add fournarin/claymation";
const NPM_INSTALL_CMD = "npm install claymation three@0.188.0";
const DEFAULT_MODEL = "google/gemini-2.5-flash";
const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const ALLOWED_SHAPES = new Set([
  "sphere",
  "ellipsoid",
  "capsule",
  "cylinder",
  "roundedBox",
  "torus",
  "cone",
]);
const ALLOWED_ANIMS = new Set([
  "none",
  "breathe",
  "bob",
  "sway",
  "tilt",
  "spin",
  "hop",
  "wave",
  "squash",
  "pulse",
  "orbit",
  "waddle",
  "jaunt",
  "dance",
  "blink",
  "wiggle",
  "strut",
]);
const ALLOWED_AXES = new Set(["x", "y", "z"]);
const MAX_PARTS = 64;

const RECOMMENDED_VISION_MODELS = [
  { id: "google/gemini-2.5-flash", tier: "paid", note: "Fast, strong spatial vision for structured 3D clay JSON." },
  { id: "openai/gpt-4o-mini", tier: "paid", note: "Low-cost vision model with reliable JSON formatting." },
  { id: "anthropic/claude-sonnet-4", tier: "paid", note: "High-detail sculpting and hierarchical rigging." },
  { id: "google/gemma-3-27b-it:free", tier: "free", note: "Free-tier multimodal option on OpenRouter (subject to rate limits)." },
];

const CLAYMATION_LOOK_RULES = [
  "Build every object procedurally from soft rounded SDF-style clay primitives (sphere, ellipsoid, capsule, cylinder, roundedBox, torus, cone) with smooth blends.",
  "Use warm matte plasticine shading (roughness 0.78-0.92) with subtle procedural thumbprint/fingerprint bump textures and smudge variation.",
  "Keep only wet/glassy accents (eyes, noses, buttons, raindrops) glossy (clearcoat + low roughness).",
  "Darken undersides and contact creases to emulate baked ambient occlusion from pressing physical clay pieces together.",
  "Animate on twos (12 fps) with subtle frame-stepped surface boil so puppets feel touched by hand between shots.",
  "Frame like a macro tabletop miniature: warm key light with soft shadows, cool rim light, matte paper sweep backdrop, and gentle wood/cardboard plinth.",
];

const CLAYMATION_SYSTEM_PROMPT = [
  "You are a stop-motion claymation sculptor and Three.js director trained on the fournarin/claymation skill (npx skills add fournarin/claymation).",
  "Look carefully at the user's reference picture (if provided) and animation description.",
  "Design a charming, recognizable, stylized miniature clay puppet or scene using ONLY procedural clay primitives.",
  "Return ONLY valid JSON (no markdown fences, no commentary) matching this exact schema:",
  JSON.stringify({
    title: "Short title (2-5 words)",
    description: "One-sentence description of the clay model and loop",
    background: "#f2ece1",
    table_color: "#cbb79c",
    key_light_color: "#fff3de",
    rim_light_color: "#bfd8f2",
    fps: 12,
    duration_sec: 4,
    boil_intensity: 0.45,
    camera: { position: [0, 1.85, 4.3], target: [0, 0.85, 0], fov: 36 },
    parts: [
      {
        id: "body",
        shape: "ellipsoid",
        color: "#d46a3e",
        position: [0, 0.6, 0],
        rotation: [0, 0, 0],
        scale: [0.7, 0.6, 0.7],
        glossy: false,
        roughness: 0.86,
        smooth_blend: 0.14,
        parent: null,
        animation: {
          type: "breathe",
          axis: "y",
          amplitude: 0.06,
          speed: 1,
          phase: 0,
        },
      },
    ],
  }),
  "Sculpting rules:",
  "- Allowed shapes: sphere, ellipsoid, capsule, cylinder, roundedBox, torus, cone.",
  "- Allowed animation.type values: none, breathe, bob, sway, tilt, spin, hop, wave, squash, pulse, orbit, waddle, jaunt, dance, blink, wiggle, strut.",
  "- Allowed animation.axis values: x, y, z.",
  "- Optional secondary_animation on any part lets a limb or body combine two motions (e.g., body 'jaunt' + 'dance', eyes 'blink', ears 'wiggle', legs 'strut').",
  "- Include 10 to 48 thoughtfully proportioned parts with parent hierarchy (e.g., root rig, torso, head, snout, cheeks, eyes, ears, horns, tufts, arms, legs, tail, props) so limbs move coherently.",
  "- Ground the base/feet near y=0 on the tabletop plinth (table surface sits at y=0).",
  "- Match the dominant colors and silhouette of the reference picture using rich matte clay hex colors (#RRGGBB).",
  "- Mark eyes, shiny buttons, glasses lenses, or wet noses with glossy: true; mark wool fleece, fur cuffs, fluffy hair, or plush accents with fuzzy: true.",
  "- Ensure the animation loop smoothly completes whole cycles within duration_sec.",
].join("\n");

function clampNum(val, min, max, fallback) {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function safeHex(val, fallback) {
  if (typeof val === "string" && /^#[0-9a-fA-F]{6}$/.test(val.trim())) {
    return val.trim().toLowerCase();
  }
  return fallback;
}

function safeId(val, fallback) {
  const clean = String(val ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return clean || fallback;
}

function safeVec3(val, fallback, min, max) {
  if (!Array.isArray(val) || val.length < 3) return fallback;
  return [
    clampNum(val[0], min, max, fallback[0]),
    clampNum(val[1], min, max, fallback[1]),
    clampNum(val[2], min, max, fallback[2]),
  ];
}

function safeJsonForHtmlScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isValidImageDataUrl(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed);
}

function isSafeHttpsUrl(raw) {
  if (typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function normalizeSceneSpec(rawSpec, overrides = {}) {
  const spec = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
  const rawParts = Array.isArray(spec.parts) ? spec.parts : [];
  const usedIds = new Set();
  const parts = [];

  for (let i = 0; i < rawParts.length && parts.length < MAX_PARTS; i++) {
    const p = rawParts[i];
    if (!p || typeof p !== "object") continue;
    let id = safeId(p.id || p.name, `part_${i + 1}`);
    while (usedIds.has(id)) {
      id = `${id}_${i + 1}`.slice(0, 48);
    }
    usedIds.add(id);

    const rawShape = String(p.shape || "sphere").trim();
    const shape = ALLOWED_SHAPES.has(rawShape) ? rawShape : "sphere";
    const glossy = Boolean(p.glossy);
    const fuzzy = !glossy && Boolean(p.fuzzy);
    const fuzziness = fuzzy ? Number(clampNum(p.fuzziness, 0.1, 1, 0.85).toFixed(2)) : 0;
    const normalizeAnim = (raw) => {
      const a = raw && typeof raw === "object" ? raw : {};
      const typeRaw = String(a.type || "none").trim().toLowerCase();
      const type = ALLOWED_ANIMS.has(typeRaw) ? typeRaw : "none";
      const axRaw = String(a.axis || "y").trim().toLowerCase();
      const ax = ALLOWED_AXES.has(axRaw) ? axRaw : "y";
      return {
        type,
        axis: ax,
        amplitude: clampNum(a.amplitude, 0, 2, type === "none" ? 0 : 0.12),
        speed: clampNum(a.speed, 0.25, 6, 1),
        phase: clampNum(a.phase, -Math.PI * 2, Math.PI * 2, 0),
      };
    };
    const animation = normalizeAnim(p.animation);
    const secondaryAnimation =
      p.secondary_animation && typeof p.secondary_animation === "object"
        ? normalizeAnim(p.secondary_animation)
        : null;

    parts.push({
      id,
      shape,
      color: safeHex(p.color, "#d46a3e"),
      position: safeVec3(p.position, [0, 0.5, 0], -12, 12),
      rotation: safeVec3(p.rotation, [0, 0, 0], -Math.PI * 2, Math.PI * 2),
      scale: safeVec3(p.scale, [0.5, 0.5, 0.5], 0.03, 8),
      glossy,
      fuzzy,
      fuzziness,
      roughness: clampNum(p.roughness, 0.05, 1, glossy ? 0.12 : fuzzy ? 0.94 : 0.86),
      smooth_blend: clampNum(p.smooth_blend, 0, 0.5, 0.12),
      parent: typeof p.parent === "string" && p.parent.trim() ? safeId(p.parent, "") : null,
      animation,
      ...(secondaryAnimation && secondaryAnimation.type !== "none"
        ? { secondary_animation: secondaryAnimation }
        : {}),
    });
  }

  // Ensure parent references point to existing earlier/declared part IDs (no self-cycles).
  const validIds = new Set(parts.map((p) => p.id));
  for (const part of parts) {
    if (part.parent && (part.parent === part.id || !validIds.has(part.parent))) {
      part.parent = null;
    }
  }

  const cam = spec.camera && typeof spec.camera === "object" ? spec.camera : {};
  const title = String(spec.title || "Claymation Scene").trim().slice(0, 80) || "Claymation Scene";
  const description = String(
    spec.description || overrides.animation_prompt || "Procedural stop-motion claymation scene.",
  )
    .trim()
    .slice(0, 320);

  return {
    schema_version: "1.0",
    toolkit: SKILL_REPO,
    title,
    description,
    background: safeHex(spec.background, "#f2ece1"),
    table_color: safeHex(spec.table_color, "#cbb79c"),
    key_light_color: safeHex(spec.key_light_color, "#fff3de"),
    rim_light_color: safeHex(spec.rim_light_color, "#bfd8f2"),
    fps: Math.round(clampNum(overrides.fps ?? spec.fps, 4, 24, 12)),
    duration_sec: Number(clampNum(overrides.duration_sec ?? spec.duration_sec, 1, 16, 4).toFixed(2)),
    boil_intensity: Number(
      clampNum(overrides.boil_intensity ?? spec.boil_intensity, 0, 1, 0.45).toFixed(2),
    ),
    camera: {
      position: safeVec3(cam.position, [0, 1.85, 4.3], -20, 20),
      target: safeVec3(cam.target, [0, 0.85, 0], -10, 10),
      fov: Math.round(clampNum(cam.fov, 18, 70, 36)),
    },
    parts,
  };
}

function extractJsonObject(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    return null;
  }
}

function buildClayModuleSource(scene) {
  const jsonText = JSON.stringify(scene, null, 2);
  return [
    "// Generated by ShimShimma 'claymation' shim",
    `// Compatible with ${SKILL_INSTALL_CMD} (${NPM_INSTALL_CMD})`,
    `export const sceneSpec = ${jsonText};`,
    "",
    "export function createClaymationScene(THREE, opts = {}) {",
    "  const spec = opts.spec || sceneSpec;",
    "  const root = new THREE.Group();",
    "  root.name = spec.title || 'claymation-scene';",
    "  const nodes = new Map();",
    "  const animated = [];",
    "",
    "  function makeGeom(part) {",
    "    const seg = part.fuzzy ? 36 : 28;",
    "    const rings = part.fuzzy ? 28 : 22;",
    "    switch (part.shape) {",
    "      case 'sphere':",
    "      case 'ellipsoid':",
    "        return new THREE.SphereGeometry(0.5, seg, rings);",
    "      case 'capsule':",
    "        return new THREE.CapsuleGeometry(0.32, 0.56, part.fuzzy ? 16 : 12, seg);",
    "      case 'cylinder':",
    "        return new THREE.CylinderGeometry(0.45, 0.48, 1, 24);",
    "      case 'cone':",
    "        return new THREE.ConeGeometry(0.48, 1, 24);",
    "      case 'torus':",
    "        return new THREE.TorusGeometry(0.4, 0.16, 16, 32);",
    "      case 'roundedBox':",
    "      default:",
    "        return new THREE.BoxGeometry(1, 1, 1, 8, 8, 8);",
    "    }",
    "  }",
    "",
    "  function applyCreaseTint(geom, part, seedIdx) {",
    "    const pos = geom.attributes.position;",
    "    const nrm = geom.attributes.normal;",
    "    const base = new THREE.Color(part.color);",
    "    const colors = new Float32Array(pos.count * 3);",
    "    let minY = Infinity, maxY = -Infinity;",
    "    for (let i = 0; i < pos.count; i++) {",
    "      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);",
    "      if (part.fuzzy && !part.glossy && nrm) {",
    "        const f = part.fuzziness || 0.85;",
    "        const tuft = (Math.abs(Math.sin(x * 16 + seedIdx * 1.3) * Math.cos(y * 15 - seedIdx * 0.7) * Math.sin(z * 16 + seedIdx)) * 0.042 + Math.abs(Math.sin((x + z) * 23 - y * 19 + seedIdx)) * 0.024) * f;",
    "        pos.setXYZ(i, x + nrm.getX(i) * tuft, y + nrm.getY(i) * tuft, z + nrm.getZ(i) * tuft);",
    "      }",
    "      const cy = pos.getY(i);",
    "      if (cy < minY) minY = cy;",
    "      if (cy > maxY) maxY = cy;",
    "    }",
    "    const span = Math.max(0.001, maxY - minY);",
    "    for (let i = 0; i < pos.count; i++) {",
    "      const t = (pos.getY(i) - minY) / span;",
    "      const shade = part.glossy ? 1 : 0.74 + 0.26 * Math.min(1, Math.max(0, t));",
    "      colors[i * 3] = base.r * shade;",
    "      colors[i * 3 + 1] = base.g * shade;",
    "      colors[i * 3 + 2] = base.b * shade;",
    "    }",
    "    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));",
    "    geom.computeVertexNormals();",
    "  }",
    "",
    "  function applyAnimChannel(a, stepped, w, pivot, mesh, baseScale) {",
    "    if (!a || !a.type || a.type === 'none') return;",
    "    const spd = a.speed || 1;",
    "    const t = stepped * w * spd + (a.phase || 0);",
    "    const s = Math.sin(t);",
    "    const amp = a.amplitude || 0;",
    "    if (a.type === 'breathe') { const d = 1 + s * amp; mesh.scale.set(mesh.scale.x * d, mesh.scale.y * (1 + s * amp * 1.15), mesh.scale.z * d); }",
    "    else if (a.type === 'bob') { pivot.position.y += s * amp; }",
    "    else if (a.type === 'hop') { const h = Math.abs(s); pivot.position.y += h * amp; const sq = 1 - 0.14 * (1 - h); mesh.scale.y *= 0.9 + 0.18 * h; mesh.scale.x /= Math.sqrt(sq); mesh.scale.z /= Math.sqrt(sq); }",
    "    else if (a.type === 'sway' || a.type === 'tilt' || a.type === 'wave') { pivot.rotation[a.axis || 'z'] += s * amp; }",
    "    else if (a.type === 'spin') { pivot.rotation[a.axis || 'y'] += t; }",
    "    else if (a.type === 'squash') { const sq = s * amp; mesh.scale.set(mesh.scale.x * (1 - sq * 0.5), mesh.scale.y * (1 + sq), mesh.scale.z * (1 - sq * 0.5)); }",
    "    else if (a.type === 'pulse') { mesh.scale.multiplyScalar(1 + s * amp); }",
    "    else if (a.type === 'orbit') { pivot.position.x += Math.cos(t) * amp; pivot.position.z += Math.sin(t) * amp; }",
    "    else if (a.type === 'waddle') { const step = Math.abs(Math.sin(t * 2)); pivot.rotation.z += s * amp; pivot.rotation.y += Math.cos(t) * amp * 0.45; pivot.position.y += step * amp * 0.55; pivot.position.x += s * amp * 0.4; }",
    "    else if (a.type === 'jaunt') { const hop = Math.abs(Math.sin(t * 2)); pivot.position.x += Math.sin(t) * amp * 1.1; pivot.position.z += Math.sin(t * 2) * amp * 0.55; pivot.position.y += hop * amp * 0.45; pivot.rotation.y += Math.cos(t) * amp * 0.6; }",
    "    else if (a.type === 'dance') { const bounce = Math.abs(Math.sin(t * 2)); pivot.position.y += bounce * amp * 0.5; pivot.rotation.y += s * amp * 0.85; pivot.rotation.z += Math.cos(t * 2) * amp * 0.35; }",
    "    else if (a.type === 'blink') { const cyc = ((t / (Math.PI * 2)) % 1 + 1) % 1; const close = cyc > 0.88 && cyc < 0.96 ? 0.12 : 1; mesh.scale.y = baseScale.y * close; }",
    "    else if (a.type === 'wiggle') { pivot.rotation[a.axis || 'z'] += (Math.sin(t * 2) * 0.68 + Math.sin(t * 3) * 0.32) * amp; }",
    "    else if (a.type === 'strut') { pivot.rotation.x += s * amp; pivot.position.y += Math.max(0, -s) * amp * 0.18; }",
    "  }",
    "",
    "  spec.parts.forEach((part, idx) => {",
    "    const pivot = new THREE.Group();",
    "    pivot.name = part.id;",
    "    pivot.position.set(part.position[0], part.position[1], part.position[2]);",
    "    pivot.rotation.set(part.rotation[0], part.rotation[1], part.rotation[2]);",
    "    const geom = makeGeom(part);",
    "    applyCreaseTint(geom, part, idx + 1);",
    "    const mat = new THREE.MeshPhysicalMaterial({",
    "      vertexColors: true,",
    "      roughness: part.glossy ? 0.12 : part.roughness,",
    "      metalness: 0,",
    "      clearcoat: part.glossy ? 0.9 : 0.04,",
    "      clearcoatRoughness: part.glossy ? 0.1 : 0.6,",
    "      sheen: part.fuzzy ? 0.9 : 0,",
    "      sheenRoughness: part.fuzzy ? 0.72 : 1,",
    "      sheenColor: new THREE.Color(part.fuzzy ? '#fff6e8' : '#000000'),",
    "    });",
    "    const mesh = new THREE.Mesh(geom, mat);",
    "    mesh.scale.set(part.scale[0], part.scale[1], part.scale[2]);",
    "    mesh.castShadow = true;",
    "    mesh.receiveShadow = true;",
    "    pivot.add(mesh);",
    "    nodes.set(part.id, { part, pivot, mesh, basePos: pivot.position.clone(), baseRot: pivot.rotation.clone(), baseScale: mesh.scale.clone() });",
    "    animated.push(nodes.get(part.id));",
    "  });",
    "",
    "  for (const entry of nodes.values()) {",
    "    const parentNode = entry.part.parent ? nodes.get(entry.part.parent) : null;",
    "    (parentNode ? parentNode.pivot : root).add(entry.pivot);",
    "  }",
    "",
    "  function update(timeSec) {",
    "    const fps = spec.fps || 12;",
    "    const duration = spec.duration_sec || 4;",
    "    const stepped = Math.floor(timeSec * fps) / fps;",
    "    const w = (Math.PI * 2) / duration;",
    "    for (const item of animated) {",
    "      const { part, pivot, mesh, basePos, baseRot, baseScale } = item;",
    "      pivot.position.copy(basePos);",
    "      pivot.rotation.copy(baseRot);",
    "      mesh.scale.copy(baseScale);",
    "      applyAnimChannel(part.animation, stepped, w, pivot, mesh, baseScale);",
    "      if (part.secondary_animation) applyAnimChannel(part.secondary_animation, stepped, w, pivot, mesh, baseScale);",
    "    }",
    "  }",
    "",
    "  return { root, nodes, update, spec };",
    "}",
    "",
  ].join("\n");
}

function buildInteractiveHtmlViewer(scene, animationPrompt) {
  const safeSceneJson = safeJsonForHtmlScript(scene);
  const safeTitle = String(scene.title || "Claymation Model")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  const safePrompt = String(animationPrompt || scene.description || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle} — Claymation Model</title>
<style>
  :root {
    --bg: ${scene.background};
    --panel: rgba(255, 251, 245, 0.86);
    --line: rgba(68, 52, 38, 0.14);
    --ink: #2a2119;
    --muted: #6e5f51;
    --accent: #c2572e;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; overflow: hidden; background: var(--bg); color: var(--ink); font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
  canvas { display: block; width: 100vw; height: 100vh; }
  .hud {
    position: fixed; top: 10px; left: 10px; max-width: 265px;
    background: rgba(255, 251, 245, 0.92); border: 1px solid var(--line); border-radius: 10px;
    padding: 8px 11px; box-shadow: 0 3px 12px rgba(24, 16, 10, 0.08);
  }
  .hud h1 { margin: 0; font-size: 14px; font-weight: 700; letter-spacing: -0.01em; }
  .hud p { margin: 3px 0 0; font-size: 11px; line-height: 1.35; color: var(--muted); }
  .hud .meta { margin-top: 5px; font-size: 10.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .dock-wrap {
    position: fixed; left: 50%; bottom: 8px; transform: translateX(-50%);
    display: flex; flex-direction: column; align-items: center; gap: 4px;
    max-width: calc(100vw - 16px); z-index: 10;
  }
  .dock-toggle {
    font-size: 10.5px; padding: 2px 9px; border-radius: 999px;
    background: rgba(255, 251, 245, 0.94); border: 1px solid var(--line);
  }
  .dock {
    display: flex; flex-wrap: nowrap; justify-content: center; align-items: center; gap: 4px;
    max-width: 100%; background: rgba(255, 251, 245, 0.94); border: 1px solid var(--line); border-radius: 10px;
    padding: 5px 7px; box-shadow: 0 3px 12px rgba(24, 16, 10, 0.08);
  }
  @media (max-width: 680px) {
    .dock { flex-wrap: wrap; }
  }
  .dock-hidden .dock { display: none; }
  button {
    appearance: none; border: 1px solid var(--line); background: #fffdf9; color: var(--ink);
    border-radius: 6px; padding: 3px 7px; font-size: 10.5px; font-weight: 600; cursor: pointer;
    white-space: nowrap;
  }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fffaf4; }
  button:hover { filter: brightness(0.97); }
  label.ctrl { display: inline-flex; align-items: center; gap: 4px; font-size: 10.5px; color: var(--muted); padding: 0 2px; white-space: nowrap; }
  input[type="range"] { width: 42px; accent-color: var(--accent); }
  select { border: 1px solid var(--line); border-radius: 6px; padding: 2px 4px; background: #fffdf9; color: var(--ink); font-size: 10.5px; }
  .fallback {
    position: fixed; inset: 0; display: none; align-items: center; justify-content: center;
    padding: 24px; text-align: center; background: var(--bg);
  }
</style>
<script type="importmap">
{
  "imports": {
    "three": "https://cdn.jsdelivr.net/npm/three@0.188.0/build/three.module.js",
    "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.188.0/examples/jsm/"
  }
}
</script>
</head>
<body>
<div class="hud">
  <h1 id="scene-title">${safeTitle}</h1>
  <p id="scene-desc">${safePrompt}</p>
  <div class="meta" id="scene-meta">Loading clay set…</div>
</div>

<div class="dock-wrap" id="dock-wrap">
  <button id="btn-toggle-dock" class="dock-toggle" type="button" title="Toggle controls (H)">Hide controls</button>
  <div class="dock" role="toolbar" aria-label="Claymation controls">
    <button id="btn-play" class="primary" type="button">Pause</button>
    <button id="btn-prev" type="button" title="Previous pose">− Frame</button>
    <button id="btn-next" type="button" title="Next pose">+ Frame</button>
    <label class="ctrl">FPS
      <select id="sel-fps">
        <option value="6">6</option>
        <option value="8">8</option>
        <option value="12">12</option>
        <option value="24">24</option>
      </select>
    </label>
    <label class="ctrl">Boil
      <input id="rng-boil" type="range" min="0" max="1" step="0.05" />
    </label>
    <label class="ctrl">Speed
      <input id="rng-speed" type="range" min="0.25" max="2.5" step="0.05" value="1" />
    </label>
    <button id="btn-reset" type="button">Reset view</button>
    <button id="btn-obj" type="button">Export OBJ</button>
    <button id="btn-json" type="button">Export JSON</button>
  </div>
</div>

<div class="fallback" id="fallback-box">
  <div>
    <h2>3D preview requires Three.js 0.188.0</h2>
    <p>You can still export the scene JSON below and render it locally with <code>npx skills add fournarin/claymation</code>.</p>
    <button id="btn-json-fallback" class="primary" type="button">Download scene JSON</button>
  </div>
</div>

<script id="clay-scene" type="application/json">${safeSceneJson}</script>
<script type="module">
const spec = JSON.parse(document.getElementById("clay-scene").textContent);

function downloadBlob(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

document.getElementById("btn-json").addEventListener("click", () => {
  downloadBlob(JSON.stringify(spec, null, 2), "claymation-scene.json", "application/json");
});
document.getElementById("btn-json-fallback").addEventListener("click", () => {
  downloadBlob(JSON.stringify(spec, null, 2), "claymation-scene.json", "application/json");
});

const dockWrap = document.getElementById("dock-wrap");
const btnToggleDock = document.getElementById("btn-toggle-dock");
function toggleDock() {
  const collapsed = dockWrap.classList.toggle("dock-hidden");
  btnToggleDock.textContent = collapsed ? "Show controls" : "Hide controls";
}
btnToggleDock.addEventListener("click", toggleDock);
window.addEventListener("keydown", (e) => {
  if (e.key === "h" || e.key === "H") toggleDock();
});

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

const titleEl = document.getElementById("scene-title");
const descEl = document.getElementById("scene-desc");
const metaEl = document.getElementById("scene-meta");
titleEl.textContent = spec.title || "Claymation Model";
descEl.textContent = spec.description || "";

const isSoftwareGl = (() => {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) return true;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return false;
  }
})();

const renderer = new THREE.WebGLRenderer({
  antialias: !isSoftwareGl,
  powerPreference: "high-performance",
  preserveDrawingBuffer: true,
});
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = !isSoftwareGl;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.domElement.addEventListener("webglcontextlost", (e) => e.preventDefault());
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(spec.background || "#f2ece1");
scene.fog = new THREE.Fog(spec.background || "#f2ece1", 8, 22);

const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
pmrem.dispose();

const camera = new THREE.PerspectiveCamera(
  spec.camera?.fov || 36,
  window.innerWidth / window.innerHeight,
  0.1,
  60
);
camera.position.set(...(spec.camera?.position || [0, 1.85, 4.3]));

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(...(spec.camera?.target || [0, 0.85, 0]));
controls.enableDamping = !isSoftwareGl;
controls.dampingFactor = 0.08;
controls.minDistance = 1.4;
controls.maxDistance = 14;
controls.maxPolarAngle = Math.PI * 0.49;
controls.update();

// Studio miniature lighting
const hemi = new THREE.HemisphereLight("#fff8ed", "#a89279", 0.92);
scene.add(hemi);

const key = new THREE.DirectionalLight(spec.key_light_color || "#fff3de", 2.05);
key.position.set(4.2, 6.2, 3.6);
key.castShadow = !isSoftwareGl;
key.shadow.mapSize.set(1024, 1024);
key.shadow.camera.near = 1;
key.shadow.camera.far = 20;
key.shadow.camera.left = -4;
key.shadow.camera.right = 4;
key.shadow.camera.top = 4;
key.shadow.camera.bottom = -4;
key.shadow.bias = -0.0005;
key.shadow.normalBias = 0.025;
scene.add(key);

const rim = new THREE.DirectionalLight(spec.rim_light_color || "#bfd8f2", 0.88);
rim.position.set(-4.5, 3.4, -3.8);
scene.add(rim);

// Procedural thumbprint + woolly felt bump textures
function makeClayBumpTexture(seed = 7, wool = false) {
  const size = 256;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const g = c.getContext("2d");
  const img = g.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const v = (y / size) * Math.PI * 2;
      let val = 128;
      if (wool) {
        const curlA = Math.sin(u * 8 + Math.cos(v * 6 + seed)) * Math.cos(v * 8 + Math.sin(u * 6 - seed));
        const curlB = Math.sin(u * 17 - v * 13 + seed * 2) * 0.5 + 0.5;
        const fiber = Math.abs(Math.sin(x * 19.3 + y * 31.7 + seed)) * 0.35;
        val = Math.round(Math.min(1, Math.max(0, 0.38 + curlA * 0.28 + curlB * 0.22 + fiber * 0.32)) * 255);
      } else {
        const dx = x / size - 0.52;
        const dy = y / size - 0.48;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const ridge = Math.sin(dist * 92 + Math.sin(u * 2 + seed) * 1.4 + Math.cos(v * 2) * 1.1) * 0.5 + 0.5;
        const smudge = Math.sin(u * 3 + seed) * Math.cos(v * 4 - seed) * 0.25 + 0.5;
        const grain = (Math.sin(x * 12.9898 + y * 78.233 + seed) * 43758.5453) % 1;
        val = Math.round((ridge * 0.45 + smudge * 0.4 + Math.abs(grain) * 0.15) * 255);
      }
      const idx = (y * size + x) * 4;
      img.data[idx] = val;
      img.data[idx + 1] = val;
      img.data[idx + 2] = val;
      img.data[idx + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(wool ? 4 : 2, wool ? 4 : 2);
  return tex;
}

const clayBump = makeClayBumpTexture(11, false);
const woolBump = makeClayBumpTexture(29, true);

const tableMat = new THREE.MeshStandardMaterial({
  color: spec.table_color || "#cbb79c",
  roughness: 0.92,
  metalness: 0,
  bumpMap: clayBump,
  bumpScale: 0.008,
});
const plinth = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 3.35, 0.28, 48), tableMat);
plinth.position.y = -0.14;
plinth.receiveShadow = true;
scene.add(plinth);

const floor = new THREE.Mesh(
  new THREE.CircleGeometry(18, 48),
  new THREE.MeshStandardMaterial({ color: spec.background || "#f2ece1", roughness: 1 })
);
floor.rotation.x = -Math.PI / 2;
floor.position.y = -0.28;
floor.receiveShadow = true;
scene.add(floor);

function buildPartGeometry(part, seedIdx) {
  let geom;
  const seg = part.fuzzy ? 38 : 30;
  const rings = part.fuzzy ? 28 : 22;
  switch (part.shape) {
    case "sphere":
    case "ellipsoid":
      geom = new THREE.SphereGeometry(0.5, seg, rings);
      break;
    case "capsule":
      geom = new THREE.CapsuleGeometry(0.32, 0.56, part.fuzzy ? 16 : 12, seg);
      break;
    case "cylinder":
      geom = new THREE.CylinderGeometry(0.45, 0.48, 1, 26, 6);
      break;
    case "cone":
      geom = new THREE.ConeGeometry(0.48, 1, 26, 6);
      break;
    case "torus":
      geom = new THREE.TorusGeometry(0.4, 0.16, 16, 36);
      break;
    case "roundedBox":
    default:
      geom = new THREE.BoxGeometry(1, 1, 1, 10, 10, 10);
      break;
  }

  // Hand-sculpted clay wobble OR soft wool curls + crease AO
  const pos = geom.attributes.position;
  const nrm = geom.attributes.normal;
  const baseColor = new THREE.Color(part.color || "#d46a3e");
  const colors = new Float32Array(pos.count * 3);
  let minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (part.fuzzy && !part.glossy && nrm) {
      const f = part.fuzziness || 0.85;
      const tuftA = Math.abs(Math.sin(x * 16 + seedIdx * 1.3) * Math.cos(y * 15 - seedIdx * 0.7) * Math.sin(z * 16 + seedIdx));
      const tuftB = Math.abs(Math.sin((x + z) * 23 - y * 19 + seedIdx));
      const disp = (tuftA * 0.044 + tuftB * 0.024) * f;
      pos.setXYZ(i, x + nrm.getX(i) * disp, y + nrm.getY(i) * disp, z + nrm.getZ(i) * disp);
    } else if (!part.glossy) {
      const n = Math.sin(x * 7.1 + seedIdx * 1.9) * Math.cos(y * 6.3 - seedIdx) * Math.sin(z * 6.7 + seedIdx * 0.7);
      const amt = 0.016;
      pos.setXYZ(i, x + n * amt, y + n * amt, z + n * amt);
    }
    const cy = pos.getY(i);
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
  }
  const span = Math.max(0.001, maxY - minY);
  for (let i = 0; i < pos.count; i++) {
    const normY = (pos.getY(i) - minY) / span;
    const ao = part.glossy ? 1 : part.fuzzy ? 0.78 + 0.22 * Math.min(1, Math.max(0, normY)) : 0.72 + 0.28 * Math.min(1, Math.max(0, normY));
    colors[i * 3] = baseColor.r * ao;
    colors[i * 3 + 1] = baseColor.g * ao;
    colors[i * 3 + 2] = baseColor.b * ao;
  }
  geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geom.computeVertexNormals();
  return geom;
}

const root = new THREE.Group();
scene.add(root);
const nodes = new Map();
const items = [];

spec.parts.forEach((part, idx) => {
  const pivot = new THREE.Group();
  pivot.name = part.id;
  pivot.position.set(...(part.position || [0, 0.5, 0]));
  pivot.rotation.set(...(part.rotation || [0, 0, 0]));

  const geom = buildPartGeometry(part, idx + 1);
  const sheenCol = new THREE.Color(part.color || "#fff7eb").lerp(new THREE.Color("#fff9ef"), 0.65);
  const mat = new THREE.MeshPhysicalMaterial({
    vertexColors: true,
    roughness: part.glossy ? 0.1 : part.roughness ?? (part.fuzzy ? 0.94 : 0.86),
    metalness: 0,
    clearcoat: part.glossy ? 0.92 : 0.03,
    clearcoatRoughness: part.glossy ? 0.08 : 0.7,
    sheen: part.fuzzy ? 0.92 : 0,
    sheenRoughness: part.fuzzy ? 0.7 : 1,
    sheenColor: sheenCol,
    bumpMap: part.glossy ? null : part.fuzzy ? woolBump : clayBump,
    bumpScale: part.glossy ? 0 : part.fuzzy ? 0.028 : 0.014,
  });

  const mesh = new THREE.Mesh(geom, mat);
  mesh.scale.set(...(part.scale || [0.5, 0.5, 0.5]));
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  pivot.add(mesh);

  const entry = {
    part,
    idx,
    pivot,
    mesh,
    basePos: pivot.position.clone(),
    baseRot: pivot.rotation.clone(),
    baseScale: mesh.scale.clone(),
  };
  nodes.set(part.id, entry);
  items.push(entry);
});

for (const entry of items) {
  const parentEntry = entry.part.parent ? nodes.get(entry.part.parent) : null;
  (parentEntry ? parentEntry.pivot : root).add(entry.pivot);
}

let playing = true;
let simTime = 0;
let fps = spec.fps || 12;
let boil = spec.boil_intensity ?? 0.45;
let speed = 1;
const duration = spec.duration_sec || 4;
let lastNow = performance.now();

const selFps = document.getElementById("sel-fps");
const rngBoil = document.getElementById("rng-boil");
const rngSpeed = document.getElementById("rng-speed");
const btnPlay = document.getElementById("btn-play");
selFps.value = String([6, 8, 12, 24].includes(fps) ? fps : 12);
rngBoil.value = String(boil);

function hashJitter(seed) {
  const v = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return (v - Math.floor(v)) * 2 - 1;
}

function applyAnimChannel(a, steppedTime, w, pivot, mesh, baseScale) {
  if (!a || !a.type || a.type === "none") return;
  const spd = a.speed || 1;
  const t = steppedTime * w * spd + (a.phase || 0);
  const s = Math.sin(t);
  const amp = a.amplitude || 0;

  if (a.type === "breathe") {
    const d = 1 + s * amp;
    mesh.scale.set(mesh.scale.x * d, mesh.scale.y * (1 + s * amp * 1.15), mesh.scale.z * d);
  } else if (a.type === "bob") {
    pivot.position.y += s * amp;
  } else if (a.type === "hop") {
    const h = Math.abs(s);
    pivot.position.y += h * amp;
    const sq = 0.9 + 0.18 * h;
    mesh.scale.y *= sq;
    mesh.scale.x /= Math.sqrt(sq);
    mesh.scale.z /= Math.sqrt(sq);
  } else if (a.type === "sway" || a.type === "tilt" || a.type === "wave") {
    pivot.rotation[a.axis || "z"] += s * amp;
  } else if (a.type === "spin") {
    pivot.rotation[a.axis || "y"] += t;
  } else if (a.type === "squash") {
    const sq = s * amp;
    mesh.scale.set(mesh.scale.x * (1 - sq * 0.5), mesh.scale.y * (1 + sq), mesh.scale.z * (1 - sq * 0.5));
  } else if (a.type === "pulse") {
    mesh.scale.multiplyScalar(1 + s * amp);
  } else if (a.type === "orbit") {
    pivot.position.x += Math.cos(t) * amp;
    pivot.position.z += Math.sin(t) * amp;
  } else if (a.type === "waddle") {
    const step = Math.abs(Math.sin(t * 2));
    pivot.rotation.z += s * amp;
    pivot.rotation.y += Math.cos(t) * amp * 0.45;
    pivot.position.y += step * amp * 0.55;
    pivot.position.x += s * amp * 0.4;
  } else if (a.type === "jaunt") {
    const hop = Math.abs(Math.sin(t * 2));
    pivot.position.x += Math.sin(t) * amp * 1.1;
    pivot.position.z += Math.sin(t * 2) * amp * 0.55;
    pivot.position.y += hop * amp * 0.45;
    pivot.rotation.y += Math.cos(t) * amp * 0.6;
  } else if (a.type === "dance") {
    const bounce = Math.abs(Math.sin(t * 2));
    pivot.position.y += bounce * amp * 0.5;
    pivot.rotation.y += s * amp * 0.85;
    pivot.rotation.z += Math.cos(t * 2) * amp * 0.35;
  } else if (a.type === "blink") {
    const cyc = ((t / (Math.PI * 2)) % 1 + 1) % 1;
    const close = cyc > 0.88 && cyc < 0.96 ? 0.12 : 1;
    mesh.scale.y = baseScale.y * close;
  } else if (a.type === "wiggle") {
    pivot.rotation[a.axis || "z"] += (Math.sin(t * 2) * 0.68 + Math.sin(t * 3) * 0.32) * amp;
  } else if (a.type === "strut") {
    pivot.rotation.x += s * amp;
    pivot.position.y += Math.max(0, -s) * amp * 0.18;
  }
}

function applyPose(timeSec) {
  const frameIdx = Math.floor(timeSec * fps);
  const steppedTime = frameIdx / fps;
  const w = (Math.PI * 2) / duration;

  for (const item of items) {
    const { part, idx, pivot, mesh, basePos, baseRot, baseScale } = item;

    pivot.position.copy(basePos);
    pivot.rotation.copy(baseRot);
    mesh.scale.copy(baseScale);

    applyAnimChannel(part.animation, steppedTime, w, pivot, mesh, baseScale);
    if (part.secondary_animation) {
      applyAnimChannel(part.secondary_animation, steppedTime, w, pivot, mesh, baseScale);
    }

    // Subtle stop-motion hand-touched surface boil (stepped per frame)
    if (!part.glossy && boil > 0) {
      const j = boil * 0.012;
      pivot.position.x += hashJitter(frameIdx * 13 + idx * 3.1) * j;
      pivot.position.y += hashJitter(frameIdx * 17 + idx * 5.7) * j * 0.65;
      pivot.rotation.z += hashJitter(frameIdx * 19 + idx * 7.3) * boil * 0.016;
    }
  }

  metaEl.textContent =
    items.length + " clay parts · " + fps + " fps (on twos) · frame " + (frameIdx % Math.max(1, Math.round(duration * fps)) + 1) + "/" + Math.max(1, Math.round(duration * fps));
}

const _expV = new THREE.Vector3();
function exportOBJ() {
  root.updateMatrixWorld(true);
  const lines = ["# Exported from ShimShimma Claymation viewer (" + (spec.title || "scene") + ")"];
  let offset = 1;
  for (const item of items) {
    lines.push("o " + item.part.id);
    const pos = item.mesh.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      _expV.fromBufferAttribute(pos, i).applyMatrix4(item.mesh.matrixWorld);
      lines.push("v " + _expV.x.toFixed(4) + " " + _expV.y.toFixed(4) + " " + _expV.z.toFixed(4));
    }
    const index = item.mesh.geometry.index;
    if (index) {
      for (let i = 0; i < index.count; i += 3) {
        lines.push("f " + (index.getX(i) + offset) + " " + (index.getX(i + 1) + offset) + " " + (index.getX(i + 2) + offset));
      }
    } else {
      for (let i = 0; i < pos.count; i += 3) {
        lines.push("f " + (i + offset) + " " + (i + 1 + offset) + " " + (i + 2 + offset));
      }
    }
    offset += pos.count;
  }
  downloadBlob(lines.join("\\n"), "claymation-model.obj", "text/plain");
}

btnPlay.addEventListener("click", () => {
  playing = !playing;
  btnPlay.textContent = playing ? "Pause" : "Play";
  lastNow = performance.now();
});
document.getElementById("btn-prev").addEventListener("click", () => {
  playing = false;
  btnPlay.textContent = "Play";
  simTime = Math.max(0, simTime - 1 / fps);
  applyPose(simTime);
});
document.getElementById("btn-next").addEventListener("click", () => {
  playing = false;
  btnPlay.textContent = "Play";
  simTime += 1 / fps;
  applyPose(simTime);
});
selFps.addEventListener("change", (e) => {
  fps = Number(e.target.value) || 12;
  applyPose(simTime);
});
rngBoil.addEventListener("input", (e) => {
  boil = Number(e.target.value) || 0;
  applyPose(simTime);
});
rngSpeed.addEventListener("input", (e) => {
  speed = Number(e.target.value) || 1;
});
document.getElementById("btn-reset").addEventListener("click", () => {
  camera.position.set(...(spec.camera?.position || [0, 1.85, 4.3]));
  controls.target.set(...(spec.camera?.target || [0, 0.85, 0]));
  controls.update();
});
document.getElementById("btn-obj").addEventListener("click", exportOBJ);

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

let frameId = 0;
function afterDraw(cb) {
  const gl = renderer.getContext();
  if (!gl || typeof gl.fenceSync !== "function") {
    frameId = window.setTimeout(cb, 80);
    return;
  }
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const poll = () => {
    const st = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
    if (st === gl.UNSIGNALED) {
      frameId = window.setTimeout(poll, 5);
    } else {
      if (sync) gl.deleteSync(sync);
      frameId = window.setTimeout(cb, 80);
    }
  };
  frameId = window.setTimeout(poll, 5);
}

applyPose(0);
function tick() {
  const now = performance.now();
  const dt = Math.min(0.15, (now - lastNow) / 1000);
  lastNow = now;
  if (playing) {
    simTime += dt * speed;
    applyPose(simTime);
  }
  controls.update();
  renderer.render(scene, camera);
  if (isSoftwareGl) afterDraw(tick);
  else frameId = requestAnimationFrame(tick);
}
tick();
</script>
</body>
</html>
`;
}

function buildModelOutputs(scene, animationPrompt) {
  const html = buildInteractiveHtmlViewer(scene, animationPrompt);
  const moduleSrc = buildClayModuleSource(scene);
  return [
    {
      name: "claymation-model.html",
      mime_type: "text/html",
      inline_value: html,
    },
    {
      name: "claymation-scene.json",
      mime_type: "application/json",
      inline_value: scene,
    },
    {
      name: "claymation-module.mjs",
      mime_type: "text/javascript",
      inline_value: moduleSrc,
    },
  ];
}

export async function ready(ctx) {
  const hasKey = Boolean(ctx?.secrets?.OPENROUTER_API_KEY);
  ctx?.log?.(
    hasKey
      ? "claymation ready: OPENROUTER_API_KEY configured for vision generation."
      : "claymation ready in spec mode (set OPENROUTER_API_KEY to enable vision generation via OpenRouter).",
  );
  return {
    ready: true,
    summary: hasKey
      ? "Claymation shim ready with OpenRouter vision + fournarin/claymation builder."
      : "Claymation shim ready (skill_guide & build_model active; set OPENROUTER_API_KEY for generate_model).",
    checks: [
      {
        name: "claymation_skill",
        ok: true,
        detail: `${SKILL_INSTALL_CMD} / ${NPM_INSTALL_CMD}`,
      },
      {
        name: "openrouter_api_key",
        ok: hasKey,
        detail: hasKey
          ? "OPENROUTER_API_KEY configured for OpenRouter vision calls."
          : "Missing OPENROUTER_API_KEY — generate_model requires it; build_model and skill_guide work without a key.",
      },
    ],
  };
}

export async function run(input, ctx) {
  const task = String(input?.task ?? "skill_guide").trim();
  const params = input?.params && typeof input.params === "object" ? input.params : {};

  if (task === "skill_guide") {
    const guide = {
      skill: SKILL_REPO,
      skill_install_cmd: SKILL_INSTALL_CMD,
      npm_install_cmd: NPM_INSTALL_CMD,
      openrouter_configured: Boolean(ctx?.secrets?.OPENROUTER_API_KEY),
      recommended_vision_models: RECOMMENDED_VISION_MODELS,
      look_rules: CLAYMATION_LOOK_RULES,
      mcp_workflow: [
        "1. Call upload_file with the user's reference picture to receive an image_artifact_id (art_...).",
        "2. Call submit_task({ shim: 'claymation', task: 'generate_model', inputs: { image_artifact_id, animation_prompt } }).",
        "3. Call get_result(job_id) to download claymation-model.html, claymation-scene.json, and claymation-module.mjs.",
        "4. Or author scene_spec with a coding agent after running `npx skills add fournarin/claymation` and call build_model directly (no API key needed).",
      ],
      scene_schema: {
        required: ["title", "parts"],
        shapes: Array.from(ALLOWED_SHAPES),
        animations: Array.from(ALLOWED_ANIMS),
        axes: Array.from(ALLOWED_AXES),
        max_parts: MAX_PARTS,
      },
    };
    return {
      status: "succeeded",
      summary: `Claymation skill guide (${SKILL_REPO})`,
      outputs: [
        {
          name: "claymation-skill-guide.json",
          mime_type: "application/json",
          inline_value: guide,
        },
      ],
      metrics: { shapes: ALLOWED_SHAPES.size, animations: ALLOWED_ANIMS.size },
    };
  }

  if (task === "build_model") {
    if (!params.scene_spec || typeof params.scene_spec !== "object") {
      return {
        status: "failed",
        summary: "Missing required object 'scene_spec'.",
        outputs: [],
      };
    }
    const scene = normalizeSceneSpec(params.scene_spec, {
      animation_prompt: params.animation_prompt,
    });
    if (scene.parts.length === 0) {
      return {
        status: "failed",
        summary: "scene_spec.parts must include at least one clay primitive.",
        outputs: [],
      };
    }
    const outputs = buildModelOutputs(scene, params.animation_prompt || scene.description);
    return {
      status: "succeeded",
      summary: `Built claymation model "${scene.title}" (${scene.parts.length} parts, ${scene.fps} fps)`,
      outputs,
      metrics: {
        part_count: scene.parts.length,
        fps: scene.fps,
        duration_sec: scene.duration_sec,
        skill: SKILL_REPO,
      },
    };
  }

  if (task === "generate_model") {
    const animationPrompt = String(params.animation_prompt ?? "").trim();
    if (animationPrompt.length < 3) {
      return {
        status: "failed",
        summary: "Missing required 'animation_prompt' (at least 3 characters).",
        outputs: [],
      };
    }

    const apiKey = String(ctx?.secrets?.OPENROUTER_API_KEY ?? "").trim();
    if (!apiKey) {
      return {
        status: "failed",
        summary:
          "OPENROUTER_API_KEY is not configured. Set OPENROUTER_API_KEY in server secrets, or use claymation.build_model with a scene_spec JSON from npx skills add fournarin/claymation.",
        outputs: [],
      };
    }

    const model = String(params.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    if (params.tier === "free" && !model.toLowerCase().endsWith(":free")) {
      return {
        status: "failed",
        summary: `Model '${model}' is not a ':free' OpenRouter model. Pick a ':free' vision model (such as google/gemma-3-27b-it:free) or omit tier: 'free'.`,
        outputs: [],
      };
    }

    let resolvedImageUrl = null;
    if (typeof params.image_data_url === "string" && params.image_data_url.trim()) {
      if (!isValidImageDataUrl(params.image_data_url)) {
        return {
          status: "failed",
          summary: "Invalid image_data_url. Provide a base64 PNG, JPEG, WebP, or GIF data URL.",
          outputs: [],
        };
      }
      resolvedImageUrl = params.image_data_url.trim();
    } else if (typeof params.image_url === "string" && params.image_url.trim()) {
      if (!isSafeHttpsUrl(params.image_url)) {
        return {
          status: "failed",
          summary: "image_url must be a valid public https:// URL.",
          outputs: [],
        };
      }
      resolvedImageUrl = params.image_url.trim();
    }

    const styleNotes = typeof params.style_notes === "string" ? params.style_notes.trim() : "";
    const fps = Math.round(clampNum(params.fps, 4, 24, 12));
    const durationSec = clampNum(params.duration_sec, 1, 16, 4);
    const boilIntensity = clampNum(params.boil_intensity, 0, 1, 0.45);
    const maxTokens = Math.round(clampNum(params.max_tokens, 512, 8192, 4096));

    const userParts = [
      {
        type: "text",
        text: [
          `Animation request: ${animationPrompt}`,
          styleNotes ? `Style notes: ${styleNotes}` : "",
          `Target timing: ${fps} fps (stop-motion on twos), ${durationSec}s loop, boil_intensity ${boilIntensity}.`,
          resolvedImageUrl
            ? "Sculpt the main subject seen in the attached reference picture as a charming procedural stop-motion claymation model."
            : "No reference picture was attached; sculpt a fitting miniature claymation model from the description alone.",
          "Return ONLY the raw JSON scene specification.",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ];

    if (resolvedImageUrl) {
      userParts.push({
        type: "image_url",
        image_url: { url: resolvedImageUrl },
      });
    }

    ctx?.log?.(
      `Calling OpenRouter model '${model}' (${resolvedImageUrl ? "with reference image" : "text-only"}).`,
    );

    const resp = await ctx.fetch(OPENROUTER_CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "ShimShimma Claymation",
      },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        max_tokens: maxTokens,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: CLAYMATION_SYSTEM_PROMPT },
          { role: "user", content: userParts },
        ],
      }),
    });

    if (!resp.ok) {
      const errBody = await resp.text();
      return {
        status: "failed",
        summary: `OpenRouter HTTP ${resp.status}: ${errBody.slice(0, 180)}`,
        outputs: [],
      };
    }

    const body = await resp.json();
    const content = body?.choices?.[0]?.message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
          : "";
    const parsedScene = extractJsonObject(text);
    if (!parsedScene || typeof parsedScene !== "object") {
      return {
        status: "failed",
        summary: "OpenRouter did not return a valid claymation JSON scene specification.",
        outputs: [],
      };
    }

    const scene = normalizeSceneSpec(parsedScene, {
      animation_prompt: animationPrompt,
      fps,
      duration_sec: durationSec,
      boil_intensity: boilIntensity,
    });
    if (scene.parts.length === 0) {
      return {
        status: "failed",
        summary: "Generated claymation scene contained zero valid parts.",
        outputs: [],
      };
    }

    const modelUsed = typeof body?.model === "string" && body.model ? body.model : model;
    const usage = body?.usage && typeof body.usage === "object" ? body.usage : {};
    const outputs = buildModelOutputs(scene, animationPrompt);

    return {
      status: "succeeded",
      summary: `Generated "${scene.title}" (${scene.parts.length} parts, ${scene.fps} fps) via ${modelUsed}`,
      outputs,
      metrics: {
        model_used: modelUsed,
        part_count: scene.parts.length,
        fps: scene.fps,
        duration_sec: scene.duration_sec,
        prompt_tokens: usage.prompt_tokens ?? 0,
        completion_tokens: usage.completion_tokens ?? 0,
        cost_usd: usage.cost ?? null,
        skill: SKILL_REPO,
      },
    };
  }

  return {
    status: "failed",
    summary: `Unknown claymation task '${task}'. Valid tasks: generate_model, build_model, skill_guide.`,
    outputs: [],
  };
}
$mjs$,
  'system',
  'ready'
)
ON CONFLICT (shim_version_id) DO NOTHING;

-- 5. Default database-level shim permissions (8 active built-in shims)
INSERT INTO public.shim_permissions (
  tenant_id, shim_name, access_class, min_role, paid_min_role, allow_anonymous, required_scopes, notes, updated_by
)
VALUES
  ('default', 'amplify-knowledge-base', 'protected', 'protected', 'protected', FALSE, ARRAY['mcp:tools'], 'Protected built-in shim (DB-configurable)', 'system'),
  ('default', 'bedrock', 'protected', 'protected', 'protected', FALSE, ARRAY['mcp:tools'], 'Protected built-in shim (DB-configurable)', 'system'),
  ('default', 'claymation', 'open', 'free', 'paid', FALSE, ARRAY['mcp:tools'], 'Open amplify_js shim (OAuth required for OpenRouter vision; skill_guide and build_model work free)', 'system'),
  ('default', 'delegate', 'protected', 'protected', 'protected', FALSE, ARRAY['mcp:tools'], 'Protected built-in shim (DB-configurable)', 'system'),
  ('default', 'openrouter', 'open', 'free', 'paid', FALSE, ARRAY['mcp:tools'], 'Open built-in shim (OAuth required)', 'system'),
  ('default', 'playwright', 'protected', 'protected', 'protected', FALSE, ARRAY['mcp:tools'], 'Protected built-in shim (DB-configurable)', 'system'),
  ('default', 'polly', 'protected', 'protected', 'protected', FALSE, ARRAY['mcp:tools'], 'Protected built-in shim (DB-configurable)', 'system'),
  ('default', 'youtube-upload', 'protected', 'protected', 'protected', FALSE, ARRAY['mcp:tools'], 'Protected built-in shim (DB-configurable)', 'system')
ON CONFLICT (tenant_id, shim_name) DO NOTHING;

-- 6. Default OAuth/Cognito principal rules (anonymous step-up + Cognito groups + safe read-only fallback)
INSERT INTO public.oauth_principals (
  principal_id, tenant_id, match_type, match_value, role,
  can_upload, can_delegate, allowed_shims, denied_shims, allowed_scopes, enabled, notes, updated_by
)
VALUES
  ('prin_anonymous',       'default', 'anonymous', '*',              'anonymous', FALSE, FALSE, ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['mcp:tools'], TRUE, 'Unauthenticated MCP callers: allowed only on shims with allow_anonymous=TRUE (free tier); step-up 401 otherwise', 'system'),
  ('prin_default_viewer',  'default', 'default',   '*',              'viewer',    FALSE, FALSE, ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['mcp:tools'], TRUE, 'Fallback role when no Cognito user/group rule matches', 'system'),
  ('prin_group_viewer',    'default', 'group',   'shim-viewer',    'viewer',    FALSE, FALSE, ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['mcp:tools'], TRUE, 'Read-only Cognito group', 'system'),
  ('prin_group_free',      'default', 'group',   'shim-free',      'free',      TRUE,  FALSE, ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['mcp:tools'], TRUE, 'Open free-tier shims + S3 uploads', 'system'),
  ('prin_group_paid',      'default', 'group',   'shim-paid',      'paid',      TRUE,  FALSE, ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['mcp:tools'], TRUE, 'Open free + paid-tier shims + S3 uploads', 'system'),
  ('prin_group_protected', 'default', 'group',   'shim-protected', 'protected', TRUE,  TRUE,  ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['mcp:tools'], TRUE, 'All protected shims + delegation', 'system'),
  ('prin_group_admin',     'default', 'group',   'shim-admin',     'admin',     TRUE,  TRUE,  ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['mcp:tools'], TRUE, 'Full workspace admin access', 'system')
ON CONFLICT (tenant_id, match_type, match_value) DO NOTHING;

-- 7. Default OAuth server settings (database-controlled; no hardcoded lists in code)
INSERT INTO public.oauth_settings (
  tenant_id, allowed_redirect_origins, scopes_supported, default_client_id,
  access_token_ttl_sec, refresh_token_ttl_sec, updated_by
)
VALUES (
  'default',
  ARRAY[
    'https://amazon.com',
    'https://console.aws.amazon.com',
    'https://muse.amazon.com',
    'https://muse.ai',
    'https://gemini.google.com',
    'https://aistudio.google.com',
    'https://quicksight.aws.amazon.com',
    'https://quick.aws.amazon.com',
    'https://claude.ai',
    'https://claude.com',
    'https://chatgpt.com',
    'https://chat.openai.com',
    'https://copilot.microsoft.com',
    'http://localhost',
    'http://127.0.0.1'
  ],
  ARRAY['mcp:tools'],
  'claude',
  86400,
  2592000,
  'system'
)
ON CONFLICT (tenant_id) DO NOTHING;


-- Flattened source: 20261230044000_add_default_oauth_origins.sql
-- Add us-east-1 QuickSight and Meta Agent (agent.meta.ai) to default OAuth redirect origins.
ALTER TABLE public.oauth_settings ENABLE ROW LEVEL SECURITY;

UPDATE public.oauth_settings
SET allowed_redirect_origins = (
  SELECT COALESCE(array_agg(origin ORDER BY min_ord), ARRAY[]::TEXT[])
  FROM (
    SELECT origin, MIN(ord) AS min_ord
    FROM unnest(
      allowed_redirect_origins || ARRAY[
        'https://us-east-1.quicksight.aws.amazon.com',
        'https://agent.meta.ai'
      ]::TEXT[]
    ) WITH ORDINALITY AS t(origin, ord)
    GROUP BY origin
  ) deduped
),
updated_at = now(),
updated_by = 'migration'
WHERE tenant_id = 'default';


-- Flattened source: 20261230050500_set_default_oauth_origins.sql
-- Replace default OAuth redirect origins with the canonical 6-origin allowlist
-- (including Google Gemini's -sandbox and -test OAuth relay hosts).
ALTER TABLE public.oauth_settings ENABLE ROW LEVEL SECURITY;

UPDATE public.oauth_settings
SET allowed_redirect_origins = ARRAY[
  'https://agent.meta.ai',
  'https://claude.ai',
  'https://oauth-redirect.googleusercontent.com',
  'https://oauth-redirect-sandbox.googleusercontent.com',
  'https://oauth-redirect-test.googleusercontent.com',
  'https://quick.aws.com'
]::TEXT[],
updated_at = now(),
updated_by = 'migration'
WHERE tenant_id = 'default';


-- Flattened source: 20261230184000_add_gemini_shim.sql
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


-- Flattened source: 20261230194500_remove_gemini_shim.sql
-- migrations/20261230194500_remove_gemini_shim.sql
-- Retire Google Gemini API shim (gemini@1.0.0) and remove its permission row.
-- Deletes shim_versions rows when unreferenced by jobs; otherwise marks them 'revoked'
-- to preserve historical job records and foreign-key integrity.
ALTER TABLE public.shim_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shim_permissions ENABLE ROW LEVEL SECURITY;

DELETE FROM public.shim_permissions
WHERE tenant_id = 'default' AND shim_name = 'gemini';

DELETE FROM public.shim_versions sv
WHERE sv.tenant_id = 'default'
  AND (sv.shim_name = 'gemini' OR sv.shim_version_id = 'gemini@1.0.0')
  AND NOT EXISTS (
    SELECT 1 FROM public.jobs j WHERE j.shim_version_id = sv.shim_version_id
  );

UPDATE public.shim_versions
SET status = 'revoked',
    unpublished_at = COALESCE(unpublished_at, now())
WHERE tenant_id = 'default'
  AND (shim_name = 'gemini' OR shim_version_id = 'gemini@1.0.0');


-- Flattened source: 20261230203000_add_cloudflare_workers_shim.sql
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


-- Flattened source: 20261230203500_add_cloudflare_workers_api_shim.sql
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


-- Flattened source: 20261230204000_rename_to_cloudflare_ai.sql
-- migrations/20261230204000_rename_to_cloudflare_ai.sql
-- Retire cloudflare-workers-api and cloudflare-workers (FK-safe) and add cloudflare-ai@1.0.0 for Cloudflare Workers AI.
ALTER TABLE public.shim_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shim_permissions ENABLE ROW LEVEL SECURITY;

DELETE FROM public.shim_permissions
WHERE tenant_id = 'default'
  AND shim_name IN ('cloudflare-workers-api', 'cloudflare-workers');

DELETE FROM public.shim_versions sv
WHERE sv.tenant_id = 'default'
  AND (
    sv.shim_name IN ('cloudflare-workers-api', 'cloudflare-workers')
    OR sv.shim_version_id IN ('cloudflare-workers-api@1.0.0', 'cloudflare-workers@1.0.0')
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.jobs j WHERE j.shim_version_id = sv.shim_version_id
  );

UPDATE public.shim_versions
SET status = 'revoked',
    unpublished_at = COALESCE(unpublished_at, now())
WHERE tenant_id = 'default'
  AND (
    shim_name IN ('cloudflare-workers-api', 'cloudflare-workers')
    OR shim_version_id IN ('cloudflare-workers-api@1.0.0', 'cloudflare-workers@1.0.0')
  );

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
  'cloudflare-ai@1.0.0',
  'default',
  'cloudflare-ai',
  '1.0.0',
  'sha256:bec75aa5be1c7422f7f241bc52c3a4095208c881987a8210f7116b4f8d8a295b',
  'hosted_api',
  'published',
  $json${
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
  '{}'::jsonb,
  now(),
  'builtin',
  FALSE,
  'sha256:bec75aa5be1c7422f7f241bc52c3a4095208c881987a8210f7116b4f8d8a295b',
  1,
  'system',
  'unverified'
)
ON CONFLICT (shim_version_id) DO NOTHING;

INSERT INTO public.shim_permissions (
  tenant_id, shim_name, access_class, min_role, paid_min_role, allow_anonymous, required_scopes, notes, updated_by
)
VALUES
  ('default', 'cloudflare-ai', 'open', 'free', 'paid', FALSE, ARRAY['mcp:tools'], 'Open built-in Cloudflare Workers AI shim (OAuth required)', 'system')
ON CONFLICT (tenant_id, shim_name) DO NOTHING;


-- Flattened source: 20261230235000_drop_oauth_default_client_id.sql
-- migrations/20261230235000_drop_oauth_default_client_id.sql
-- Drop obsolete default_client_id from public.oauth_settings and normalize Gemini OAuth client display names.
ALTER TABLE public.oauth_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_clients ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.oauth_settings
  DROP COLUMN IF EXISTS default_client_id;

UPDATE public.oauth_clients
SET client_name = 'Gemini',
    updated_at = now()
WHERE tenant_id = 'default'
  AND (
    lower(client_name) IN ('google', 'google gemini')
    OR EXISTS (
      SELECT 1
      FROM unnest(redirect_uris) AS u
      WHERE lower(u) LIKE 'https://%.googleusercontent.com/%'
         OR lower(u) LIKE 'https://%.google.com/%'
    )
  );


-- Flattened source: 20261231002800_update_shim_defaults.sql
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


-- Flattened source: 20261231010000_aliases_drop_tiers_and_spend.sql
-- Migration: Add client aliases, remove free/paid tiers, remove spending caps
-- Safe and idempotent on environments that have applied earlier migrations.

-- 1. Client aliases on OAuth Dynamic Client Registrations
ALTER TABLE public.oauth_clients
  ADD COLUMN IF NOT EXISTS alias TEXT;

ALTER TABLE public.oauth_clients ENABLE ROW LEVEL SECURITY;

-- 2. Remove paid_min_role and replace free/paid roles with member
ALTER TABLE public.shim_permissions
  DROP COLUMN IF EXISTS paid_min_role;

ALTER TABLE public.shim_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_principals ENABLE ROW LEVEL SECURITY;

-- Drop existing role CHECK constraints before migrating values
ALTER TABLE public.shim_permissions
  DROP CONSTRAINT IF EXISTS shim_permissions_min_role_check;
ALTER TABLE public.oauth_principals
  DROP CONSTRAINT IF EXISTS oauth_principals_role_check;
ALTER TABLE public.oauth_clients
  DROP CONSTRAINT IF EXISTS oauth_clients_max_role_check;

-- Migrate existing free/paid values to member
UPDATE public.shim_permissions
SET min_role = 'member',
    updated_at = now()
WHERE min_role IN ('free', 'paid');

UPDATE public.oauth_principals
SET role = 'member',
    updated_at = now()
WHERE role IN ('free', 'paid');

UPDATE public.oauth_clients
SET max_role = 'member',
    updated_at = now()
WHERE max_role IN ('free', 'paid');

-- Replace legacy prin_group_free / prin_group_paid with single prin_group_member
DELETE FROM public.oauth_principals
WHERE tenant_id = 'default'
  AND principal_id IN ('prin_group_free', 'prin_group_paid');

INSERT INTO public.oauth_principals (
  principal_id, tenant_id, match_type, match_value, role,
  can_upload, can_delegate, allowed_shims, denied_shims, allowed_scopes, enabled, notes, updated_by
)
VALUES (
  'prin_group_member', 'default', 'group', 'shim-member', 'member',
  TRUE, FALSE, ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['mcp:tools'], TRUE,
  'Signed-in member group with open shim & S3 upload access', 'system'
)
ON CONFLICT (tenant_id, match_type, match_value) DO UPDATE SET
  role = EXCLUDED.role,
  can_upload = EXCLUDED.can_upload,
  notes = EXCLUDED.notes,
  updated_at = now();

-- Re-add updated CHECK constraints with member instead of free/paid
ALTER TABLE public.shim_permissions
  ALTER COLUMN min_role SET DEFAULT 'member';

ALTER TABLE public.shim_permissions
  ADD CONSTRAINT shim_permissions_min_role_check
  CHECK (min_role IN ('anonymous', 'viewer', 'member', 'protected', 'admin'));

ALTER TABLE public.oauth_principals
  ADD CONSTRAINT oauth_principals_role_check
  CHECK (role IN ('anonymous', 'viewer', 'member', 'protected', 'admin'));

ALTER TABLE public.oauth_clients
  ADD CONSTRAINT oauth_clients_max_role_check
  CHECK (max_role IN ('viewer', 'member', 'protected', 'admin'));

-- 3. Remove spending caps ledger table
ALTER TABLE public.jobs
  DROP COLUMN IF EXISTS spend_entry_id;

DROP TABLE IF EXISTS public.spend_ledger;

-- 4. Update shim manifests to drop tier/target_tier inputs
-- Update openrouter@1.0.0 manifest (remove tier/target_tier fields)
UPDATE public.shim_versions
SET manifest_json = $json$
{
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
}
$json$::jsonb,
    modified_at = now()
WHERE tenant_id = 'default' AND shim_version_id = 'openrouter@1.0.0';

-- Update cloudflare-ai@1.0.0 manifest (remove tier/target_tier fields)
UPDATE public.shim_versions
SET manifest_json = $json$
{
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
}
$json$::jsonb,
    modified_at = now()
WHERE tenant_id = 'default' AND shim_version_id = 'cloudflare-ai@1.0.0';

-- Update claymation@1.0.0 manifest (remove tier/target_tier fields)
UPDATE public.shim_versions
SET manifest_json = $json$
{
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
}
$json$::jsonb,
    modified_at = now()
WHERE tenant_id = 'default' AND shim_version_id = 'claymation@1.0.0';

-- Update delegate@1.0.0 manifest (remove tier/target_tier fields)
UPDATE public.shim_versions
SET manifest_json = $json$
{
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
      "registration_note": "Clients connect via Remote MCP (/api/mcp) with OAuth 2.1 + PKCE (and optional Amazon Cognito RBAC). Each registration gets a memorable two-word alias (e.g. gemini-fuzzy-ferret) and roles ('consumer', 'provider', or 'both') are managed in Postgres and Settings."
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
      "2. Call MCP submit_task for delegate@1.0.0 task 'delegate_task' (or 'delegate_fanout') with target_client_id (a specific aliased client or family like 'gemini'), capability ('skill', 'flow', 'tool', or 'text_prompt'), prompt, and optional action_type, target_action, action_inputs, and execution_mode ('passthrough' for remote skills/flows).",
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
            "description": "Target chat ID or family (e.g. 'gemini', 'gemini-fuzzy-ferret', 'muse', 'quick', 'codex', 'claude')."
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
            "description": "List of target chat IDs or families (e.g. ['gemini', 'muse', 'claude'])."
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
}
$json$::jsonb,
    modified_at = now()
WHERE tenant_id = 'default' AND shim_version_id = 'delegate@1.0.0';

-- 5. Sync claymation bundle source (remove tier check in generate_model)
UPDATE public.shim_bundles
SET source_code = $code$const SKILL_REPO = "fournarin/claymation";
const SKILL_INSTALL_CMD = "npx skills add fournarin/claymation";
const NPM_INSTALL_CMD = "npm install claymation three@0.188.0";
const DEFAULT_MODEL = "google/gemma-3-27b-it:free";
const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const ALLOWED_SHAPES = new Set([
  "sphere",
  "ellipsoid",
  "capsule",
  "cylinder",
  "roundedBox",
  "torus",
  "cone",
]);
const ALLOWED_ANIMS = new Set([
  "none",
  "breathe",
  "bob",
  "sway",
  "tilt",
  "spin",
  "hop",
  "wave",
  "squash",
  "pulse",
  "orbit",
  "waddle",
  "jaunt",
  "dance",
  "blink",
  "wiggle",
  "strut",
]);
const ALLOWED_AXES = new Set(["x", "y", "z"]);
const MAX_PARTS = 64;

const RECOMMENDED_VISION_MODELS = [
  { id: "google/gemma-3-27b-it:free", note: "Default multimodal option on OpenRouter (subject to rate limits)." },
  { id: "google/gemini-2.5-flash", note: "Fast, strong spatial vision for structured 3D clay JSON." },
  { id: "openai/gpt-4o-mini", note: "Low-cost vision model with reliable JSON formatting." },
  { id: "anthropic/claude-sonnet-4", note: "High-detail sculpting and hierarchical rigging." },
];

const CLAYMATION_LOOK_RULES = [
  "Build every object procedurally from soft rounded SDF-style clay primitives (sphere, ellipsoid, capsule, cylinder, roundedBox, torus, cone) with smooth blends.",
  "Use warm matte plasticine shading (roughness 0.78-0.92) with subtle procedural thumbprint/fingerprint bump textures and smudge variation.",
  "Keep only wet/glassy accents (eyes, noses, buttons, raindrops) glossy (clearcoat + low roughness).",
  "Darken undersides and contact creases to emulate baked ambient occlusion from pressing physical clay pieces together.",
  "Animate on twos (12 fps) with subtle frame-stepped surface boil so puppets feel touched by hand between shots.",
  "Frame like a macro tabletop miniature: warm key light with soft shadows, cool rim light, matte paper sweep backdrop, and gentle wood/cardboard plinth.",
];

const CLAYMATION_SYSTEM_PROMPT = [
  "You are a stop-motion claymation sculptor and Three.js director trained on the fournarin/claymation skill (npx skills add fournarin/claymation).",
  "Look carefully at the user's reference picture (if provided) and animation description.",
  "Design a charming, recognizable, stylized miniature clay puppet or scene using ONLY procedural clay primitives.",
  "Return ONLY valid JSON (no markdown fences, no commentary) matching this exact schema:",
  JSON.stringify({
    title: "Short title (2-5 words)",
    description: "One-sentence description of the clay model and loop",
    background: "#f2ece1",
    table_color: "#cbb79c",
    key_light_color: "#fff3de",
    rim_light_color: "#bfd8f2",
    fps: 12,
    duration_sec: 4,
    boil_intensity: 0.45,
    camera: { position: [0, 1.85, 4.3], target: [0, 0.85, 0], fov: 36 },
    parts: [
      {
        id: "body",
        shape: "ellipsoid",
        color: "#d46a3e",
        position: [0, 0.6, 0],
        rotation: [0, 0, 0],
        scale: [0.7, 0.6, 0.7],
        glossy: false,
        roughness: 0.86,
        smooth_blend: 0.14,
        parent: null,
        animation: {
          type: "breathe",
          axis: "y",
          amplitude: 0.06,
          speed: 1,
          phase: 0,
        },
      },
    ],
  }),
  "Sculpting rules:",
  "- Allowed shapes: sphere, ellipsoid, capsule, cylinder, roundedBox, torus, cone.",
  "- Allowed animation.type values: none, breathe, bob, sway, tilt, spin, hop, wave, squash, pulse, orbit, waddle, jaunt, dance, blink, wiggle, strut.",
  "- Allowed animation.axis values: x, y, z.",
  "- Optional secondary_animation on any part lets a limb or body combine two motions (e.g., body 'jaunt' + 'dance', eyes 'blink', ears 'wiggle', legs 'strut').",
  "- Include 10 to 48 thoughtfully proportioned parts with parent hierarchy (e.g., root rig, torso, head, snout, cheeks, eyes, ears, horns, tufts, arms, legs, tail, props) so limbs move coherently.",
  "- Ground the base/feet near y=0 on the tabletop plinth (table surface sits at y=0).",
  "- Match the dominant colors and silhouette of the reference picture using rich matte clay hex colors (#RRGGBB).",
  "- Mark eyes, shiny buttons, glasses lenses, or wet noses with glossy: true; mark wool fleece, fur cuffs, fluffy hair, or plush accents with fuzzy: true.",
  "- Ensure the animation loop smoothly completes whole cycles within duration_sec.",
].join("\n");

function clampNum(val, min, max, fallback) {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function safeHex(val, fallback) {
  if (typeof val === "string" && /^#[0-9a-fA-F]{6}$/.test(val.trim())) {
    return val.trim().toLowerCase();
  }
  return fallback;
}

function safeId(val, fallback) {
  const clean = String(val ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return clean || fallback;
}

function safeVec3(val, fallback, min, max) {
  if (!Array.isArray(val) || val.length < 3) return fallback;
  return [
    clampNum(val[0], min, max, fallback[0]),
    clampNum(val[1], min, max, fallback[1]),
    clampNum(val[2], min, max, fallback[2]),
  ];
}

function safeJsonForHtmlScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isValidImageDataUrl(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed);
}

function isSafeHttpsUrl(raw) {
  if (typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function normalizeSceneSpec(rawSpec, overrides = {}) {
  const spec = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
  const rawParts = Array.isArray(spec.parts) ? spec.parts : [];
  const usedIds = new Set();
  const parts = [];

  for (let i = 0; i < rawParts.length && parts.length < MAX_PARTS; i++) {
    const p = rawParts[i];
    if (!p || typeof p !== "object") continue;
    let id = safeId(p.id || p.name, `part_${i + 1}`);
    while (usedIds.has(id)) {
      id = `${id}_${i + 1}`.slice(0, 48);
    }
    usedIds.add(id);

    const rawShape = String(p.shape || "sphere").trim();
    const shape = ALLOWED_SHAPES.has(rawShape) ? rawShape : "sphere";
    const glossy = Boolean(p.glossy);
    const fuzzy = !glossy && Boolean(p.fuzzy);
    const fuzziness = fuzzy ? Number(clampNum(p.fuzziness, 0.1, 1, 0.85).toFixed(2)) : 0;
    const normalizeAnim = (raw) => {
      const a = raw && typeof raw === "object" ? raw : {};
      const typeRaw = String(a.type || "none").trim().toLowerCase();
      const type = ALLOWED_ANIMS.has(typeRaw) ? typeRaw : "none";
      const axRaw = String(a.axis || "y").trim().toLowerCase();
      const ax = ALLOWED_AXES.has(axRaw) ? axRaw : "y";
      return {
        type,
        axis: ax,
        amplitude: clampNum(a.amplitude, 0, 2, type === "none" ? 0 : 0.12),
        speed: clampNum(a.speed, 0.25, 6, 1),
        phase: clampNum(a.phase, -Math.PI * 2, Math.PI * 2, 0),
      };
    };
    const animation = normalizeAnim(p.animation);
    const secondaryAnimation =
      p.secondary_animation && typeof p.secondary_animation === "object"
        ? normalizeAnim(p.secondary_animation)
        : null;

    parts.push({
      id,
      shape,
      color: safeHex(p.color, "#d46a3e"),
      position: safeVec3(p.position, [0, 0.5, 0], -12, 12),
      rotation: safeVec3(p.rotation, [0, 0, 0], -Math.PI * 2, Math.PI * 2),
      scale: safeVec3(p.scale, [0.5, 0.5, 0.5], 0.03, 8),
      glossy,
      fuzzy,
      fuzziness,
      roughness: clampNum(p.roughness, 0.05, 1, glossy ? 0.12 : fuzzy ? 0.94 : 0.86),
      smooth_blend: clampNum(p.smooth_blend, 0, 0.5, 0.12),
      parent: typeof p.parent === "string" && p.parent.trim() ? safeId(p.parent, "") : null,
      animation,
      ...(secondaryAnimation && secondaryAnimation.type !== "none"
        ? { secondary_animation: secondaryAnimation }
        : {}),
    });
  }

  // Ensure parent references point to existing earlier/declared part IDs (no self-cycles).
  const validIds = new Set(parts.map((p) => p.id));
  for (const part of parts) {
    if (part.parent && (part.parent === part.id || !validIds.has(part.parent))) {
      part.parent = null;
    }
  }

  const cam = spec.camera && typeof spec.camera === "object" ? spec.camera : {};
  const title = String(spec.title || "Claymation Scene").trim().slice(0, 80) || "Claymation Scene";
  const description = String(
    spec.description || overrides.animation_prompt || "Procedural stop-motion claymation scene.",
  )
    .trim()
    .slice(0, 320);

  return {
    schema_version: "1.0",
    toolkit: SKILL_REPO,
    title,
    description,
    background: safeHex(spec.background, "#f2ece1"),
    table_color: safeHex(spec.table_color, "#cbb79c"),
    key_light_color: safeHex(spec.key_light_color, "#fff3de"),
    rim_light_color: safeHex(spec.rim_light_color, "#bfd8f2"),
    fps: Math.round(clampNum(overrides.fps ?? spec.fps, 4, 24, 12)),
    duration_sec: Number(clampNum(overrides.duration_sec ?? spec.duration_sec, 1, 16, 4).toFixed(2)),
    boil_intensity: Number(
      clampNum(overrides.boil_intensity ?? spec.boil_intensity, 0, 1, 0.45).toFixed(2),
    ),
    camera: {
      position: safeVec3(cam.position, [0, 1.85, 4.3], -20, 20),
      target: safeVec3(cam.target, [0, 0.85, 0], -10, 10),
      fov: Math.round(clampNum(cam.fov, 18, 70, 36)),
    },
    parts,
  };
}

function extractJsonObject(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    return null;
  }
}

function buildClayModuleSource(scene) {
  const jsonText = JSON.stringify(scene, null, 2);
  return [
    "// Generated by ShimShimma 'claymation' shim",
    `// Compatible with ${SKILL_INSTALL_CMD} (${NPM_INSTALL_CMD})`,
    `export const sceneSpec = ${jsonText};`,
    "",
    "export function createClaymationScene(THREE, opts = {}) {",
    "  const spec = opts.spec || sceneSpec;",
    "  const root = new THREE.Group();",
    "  root.name = spec.title || 'claymation-scene';",
    "  const nodes = new Map();",
    "  const animated = [];",
    "",
    "  function makeGeom(part) {",
    "    const seg = part.fuzzy ? 36 : 28;",
    "    const rings = part.fuzzy ? 28 : 22;",
    "    switch (part.shape) {",
    "      case 'sphere':",
    "      case 'ellipsoid':",
    "        return new THREE.SphereGeometry(0.5, seg, rings);",
    "      case 'capsule':",
    "        return new THREE.CapsuleGeometry(0.32, 0.56, part.fuzzy ? 16 : 12, seg);",
    "      case 'cylinder':",
    "        return new THREE.CylinderGeometry(0.45, 0.48, 1, 24);",
    "      case 'cone':",
    "        return new THREE.ConeGeometry(0.48, 1, 24);",
    "      case 'torus':",
    "        return new THREE.TorusGeometry(0.4, 0.16, 16, 32);",
    "      case 'roundedBox':",
    "      default:",
    "        return new THREE.BoxGeometry(1, 1, 1, 8, 8, 8);",
    "    }",
    "  }",
    "",
    "  function applyCreaseTint(geom, part, seedIdx) {",
    "    const pos = geom.attributes.position;",
    "    const nrm = geom.attributes.normal;",
    "    const base = new THREE.Color(part.color);",
    "    const colors = new Float32Array(pos.count * 3);",
    "    let minY = Infinity, maxY = -Infinity;",
    "    for (let i = 0; i < pos.count; i++) {",
    "      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);",
    "      if (part.fuzzy && !part.glossy && nrm) {",
    "        const f = part.fuzziness || 0.85;",
    "        const tuft = (Math.abs(Math.sin(x * 16 + seedIdx * 1.3) * Math.cos(y * 15 - seedIdx * 0.7) * Math.sin(z * 16 + seedIdx)) * 0.042 + Math.abs(Math.sin((x + z) * 23 - y * 19 + seedIdx)) * 0.024) * f;",
    "        pos.setXYZ(i, x + nrm.getX(i) * tuft, y + nrm.getY(i) * tuft, z + nrm.getZ(i) * tuft);",
    "      }",
    "      const cy = pos.getY(i);",
    "      if (cy < minY) minY = cy;",
    "      if (cy > maxY) maxY = cy;",
    "    }",
    "    const span = Math.max(0.001, maxY - minY);",
    "    for (let i = 0; i < pos.count; i++) {",
    "      const t = (pos.getY(i) - minY) / span;",
    "      const shade = part.glossy ? 1 : 0.74 + 0.26 * Math.min(1, Math.max(0, t));",
    "      colors[i * 3] = base.r * shade;",
    "      colors[i * 3 + 1] = base.g * shade;",
    "      colors[i * 3 + 2] = base.b * shade;",
    "    }",
    "    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));",
    "    geom.computeVertexNormals();",
    "  }",
    "",
    "  function applyAnimChannel(a, stepped, w, pivot, mesh, baseScale) {",
    "    if (!a || !a.type || a.type === 'none') return;",
    "    const spd = a.speed || 1;",
    "    const t = stepped * w * spd + (a.phase || 0);",
    "    const s = Math.sin(t);",
    "    const amp = a.amplitude || 0;",
    "    if (a.type === 'breathe') { const d = 1 + s * amp; mesh.scale.set(mesh.scale.x * d, mesh.scale.y * (1 + s * amp * 1.15), mesh.scale.z * d); }",
    "    else if (a.type === 'bob') { pivot.position.y += s * amp; }",
    "    else if (a.type === 'hop') { const h = Math.abs(s); pivot.position.y += h * amp; const sq = 1 - 0.14 * (1 - h); mesh.scale.y *= 0.9 + 0.18 * h; mesh.scale.x /= Math.sqrt(sq); mesh.scale.z /= Math.sqrt(sq); }",
    "    else if (a.type === 'sway' || a.type === 'tilt' || a.type === 'wave') { pivot.rotation[a.axis || 'z'] += s * amp; }",
    "    else if (a.type === 'spin') { pivot.rotation[a.axis || 'y'] += t; }",
    "    else if (a.type === 'squash') { const sq = s * amp; mesh.scale.set(mesh.scale.x * (1 - sq * 0.5), mesh.scale.y * (1 + sq), mesh.scale.z * (1 - sq * 0.5)); }",
    "    else if (a.type === 'pulse') { mesh.scale.multiplyScalar(1 + s * amp); }",
    "    else if (a.type === 'orbit') { pivot.position.x += Math.cos(t) * amp; pivot.position.z += Math.sin(t) * amp; }",
    "    else if (a.type === 'waddle') { const step = Math.abs(Math.sin(t * 2)); pivot.rotation.z += s * amp; pivot.rotation.y += Math.cos(t) * amp * 0.45; pivot.position.y += step * amp * 0.55; pivot.position.x += s * amp * 0.4; }",
    "    else if (a.type === 'jaunt') { const hop = Math.abs(Math.sin(t * 2)); pivot.position.x += Math.sin(t) * amp * 1.1; pivot.position.z += Math.sin(t * 2) * amp * 0.55; pivot.position.y += hop * amp * 0.45; pivot.rotation.y += Math.cos(t) * amp * 0.6; }",
    "    else if (a.type === 'dance') { const bounce = Math.abs(Math.sin(t * 2)); pivot.position.y += bounce * amp * 0.5; pivot.rotation.y += s * amp * 0.85; pivot.rotation.z += Math.cos(t * 2) * amp * 0.35; }",
    "    else if (a.type === 'blink') { const cyc = ((t / (Math.PI * 2)) % 1 + 1) % 1; const close = cyc > 0.88 && cyc < 0.96 ? 0.12 : 1; mesh.scale.y = baseScale.y * close; }",
    "    else if (a.type === 'wiggle') { pivot.rotation[a.axis || 'z'] += (Math.sin(t * 2) * 0.68 + Math.sin(t * 3) * 0.32) * amp; }",
    "    else if (a.type === 'strut') { pivot.rotation.x += s * amp; pivot.position.y += Math.max(0, -s) * amp * 0.18; }",
    "  }",
    "",
    "  spec.parts.forEach((part, idx) => {",
    "    const pivot = new THREE.Group();",
    "    pivot.name = part.id;",
    "    pivot.position.set(part.position[0], part.position[1], part.position[2]);",
    "    pivot.rotation.set(part.rotation[0], part.rotation[1], part.rotation[2]);",
    "    const geom = makeGeom(part);",
    "    applyCreaseTint(geom, part, idx + 1);",
    "    const mat = new THREE.MeshPhysicalMaterial({",
    "      vertexColors: true,",
    "      roughness: part.glossy ? 0.12 : part.roughness,",
    "      metalness: 0,",
    "      clearcoat: part.glossy ? 0.9 : 0.04,",
    "      clearcoatRoughness: part.glossy ? 0.1 : 0.6,",
    "      sheen: part.fuzzy ? 0.9 : 0,",
    "      sheenRoughness: part.fuzzy ? 0.72 : 1,",
    "      sheenColor: new THREE.Color(part.fuzzy ? '#fff6e8' : '#000000'),",
    "    });",
    "    const mesh = new THREE.Mesh(geom, mat);",
    "    mesh.scale.set(part.scale[0], part.scale[1], part.scale[2]);",
    "    mesh.castShadow = true;",
    "    mesh.receiveShadow = true;",
    "    pivot.add(mesh);",
    "    nodes.set(part.id, { part, pivot, mesh, basePos: pivot.position.clone(), baseRot: pivot.rotation.clone(), baseScale: mesh.scale.clone() });",
    "    animated.push(nodes.get(part.id));",
    "  });",
    "",
    "  for (const entry of nodes.values()) {",
    "    const parentNode = entry.part.parent ? nodes.get(entry.part.parent) : null;",
    "    (parentNode ? parentNode.pivot : root).add(entry.pivot);",
    "  }",
    "",
    "  function update(timeSec) {",
    "    const fps = spec.fps || 12;",
    "    const duration = spec.duration_sec || 4;",
    "    const stepped = Math.floor(timeSec * fps) / fps;",
    "    const w = (Math.PI * 2) / duration;",
    "    for (const item of animated) {",
    "      const { part, pivot, mesh, basePos, baseRot, baseScale } = item;",
    "      pivot.position.copy(basePos);",
    "      pivot.rotation.copy(baseRot);",
    "      mesh.scale.copy(baseScale);",
    "      applyAnimChannel(part.animation, stepped, w, pivot, mesh, baseScale);",
    "      if (part.secondary_animation) applyAnimChannel(part.secondary_animation, stepped, w, pivot, mesh, baseScale);",
    "    }",
    "  }",
    "",
    "  return { root, nodes, update, spec };",
    "}",
    "",
  ].join("\n");
}

function buildInteractiveHtmlViewer(scene, animationPrompt) {
  const safeSceneJson = safeJsonForHtmlScript(scene);
  const safeTitle = String(scene.title || "Claymation Model")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  const safePrompt = String(animationPrompt || scene.description || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle} — Claymation Model</title>
<style>
  :root {
    --bg: ${scene.background};
    --panel: rgba(255, 251, 245, 0.86);
    --line: rgba(68, 52, 38, 0.14);
    --ink: #2a2119;
    --muted: #6e5f51;
    --accent: #c2572e;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; overflow: hidden; background: var(--bg); color: var(--ink); font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
  canvas { display: block; width: 100vw; height: 100vh; }
  .hud {
    position: fixed; top: 10px; left: 10px; max-width: 265px;
    background: rgba(255, 251, 245, 0.92); border: 1px solid var(--line); border-radius: 10px;
    padding: 8px 11px; box-shadow: 0 3px 12px rgba(24, 16, 10, 0.08);
  }
  .hud h1 { margin: 0; font-size: 14px; font-weight: 700; letter-spacing: -0.01em; }
  .hud p { margin: 3px 0 0; font-size: 11px; line-height: 1.35; color: var(--muted); }
  .hud .meta { margin-top: 5px; font-size: 10.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .dock-wrap {
    position: fixed; left: 50%; bottom: 8px; transform: translateX(-50%);
    display: flex; flex-direction: column; align-items: center; gap: 4px;
    max-width: calc(100vw - 16px); z-index: 10;
  }
  .dock-toggle {
    font-size: 10.5px; padding: 2px 9px; border-radius: 999px;
    background: rgba(255, 251, 245, 0.94); border: 1px solid var(--line);
  }
  .dock {
    display: flex; flex-wrap: nowrap; justify-content: center; align-items: center; gap: 4px;
    max-width: 100%; background: rgba(255, 251, 245, 0.94); border: 1px solid var(--line); border-radius: 10px;
    padding: 5px 7px; box-shadow: 0 3px 12px rgba(24, 16, 10, 0.08);
  }
  @media (max-width: 680px) {
    .dock { flex-wrap: wrap; }
  }
  .dock-hidden .dock { display: none; }
  button {
    appearance: none; border: 1px solid var(--line); background: #fffdf9; color: var(--ink);
    border-radius: 6px; padding: 3px 7px; font-size: 10.5px; font-weight: 600; cursor: pointer;
    white-space: nowrap;
  }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fffaf4; }
  button:hover { filter: brightness(0.97); }
  label.ctrl { display: inline-flex; align-items: center; gap: 4px; font-size: 10.5px; color: var(--muted); padding: 0 2px; white-space: nowrap; }
  input[type="range"] { width: 42px; accent-color: var(--accent); }
  select { border: 1px solid var(--line); border-radius: 6px; padding: 2px 4px; background: #fffdf9; color: var(--ink); font-size: 10.5px; }
  .fallback {
    position: fixed; inset: 0; display: none; align-items: center; justify-content: center;
    padding: 24px; text-align: center; background: var(--bg);
  }
</style>
<script type="importmap">
{
  "imports": {
    "three": "https://cdn.jsdelivr.net/npm/three@0.188.0/build/three.module.js",
    "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.188.0/examples/jsm/"
  }
}
</script>
</head>
<body>
<div class="hud">
  <h1 id="scene-title">${safeTitle}</h1>
  <p id="scene-desc">${safePrompt}</p>
  <div class="meta" id="scene-meta">Loading clay set…</div>
</div>

<div class="dock-wrap" id="dock-wrap">
  <button id="btn-toggle-dock" class="dock-toggle" type="button" title="Toggle controls (H)">Hide controls</button>
  <div class="dock" role="toolbar" aria-label="Claymation controls">
    <button id="btn-play" class="primary" type="button">Pause</button>
    <button id="btn-prev" type="button" title="Previous pose">− Frame</button>
    <button id="btn-next" type="button" title="Next pose">+ Frame</button>
    <label class="ctrl">FPS
      <select id="sel-fps">
        <option value="6">6</option>
        <option value="8">8</option>
        <option value="12">12</option>
        <option value="24">24</option>
      </select>
    </label>
    <label class="ctrl">Boil
      <input id="rng-boil" type="range" min="0" max="1" step="0.05" />
    </label>
    <label class="ctrl">Speed
      <input id="rng-speed" type="range" min="0.25" max="2.5" step="0.05" value="1" />
    </label>
    <button id="btn-reset" type="button">Reset view</button>
    <button id="btn-obj" type="button">Export OBJ</button>
    <button id="btn-json" type="button">Export JSON</button>
  </div>
</div>

<div class="fallback" id="fallback-box">
  <div>
    <h2>3D preview requires Three.js 0.188.0</h2>
    <p>You can still export the scene JSON below and render it locally with <code>npx skills add fournarin/claymation</code>.</p>
    <button id="btn-json-fallback" class="primary" type="button">Download scene JSON</button>
  </div>
</div>

<script id="clay-scene" type="application/json">${safeSceneJson}</script>
<script type="module">
const spec = JSON.parse(document.getElementById("clay-scene").textContent);

function downloadBlob(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

document.getElementById("btn-json").addEventListener("click", () => {
  downloadBlob(JSON.stringify(spec, null, 2), "claymation-scene.json", "application/json");
});
document.getElementById("btn-json-fallback").addEventListener("click", () => {
  downloadBlob(JSON.stringify(spec, null, 2), "claymation-scene.json", "application/json");
});

const dockWrap = document.getElementById("dock-wrap");
const btnToggleDock = document.getElementById("btn-toggle-dock");
function toggleDock() {
  const collapsed = dockWrap.classList.toggle("dock-hidden");
  btnToggleDock.textContent = collapsed ? "Show controls" : "Hide controls";
}
btnToggleDock.addEventListener("click", toggleDock);
window.addEventListener("keydown", (e) => {
  if (e.key === "h" || e.key === "H") toggleDock();
});

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

const titleEl = document.getElementById("scene-title");
const descEl = document.getElementById("scene-desc");
const metaEl = document.getElementById("scene-meta");
titleEl.textContent = spec.title || "Claymation Model";
descEl.textContent = spec.description || "";

const isSoftwareGl = (() => {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) return true;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return false;
  }
})();

const renderer = new THREE.WebGLRenderer({
  antialias: !isSoftwareGl,
  powerPreference: "high-performance",
  preserveDrawingBuffer: true,
});
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = !isSoftwareGl;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.domElement.addEventListener("webglcontextlost", (e) => e.preventDefault());
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(spec.background || "#f2ece1");
scene.fog = new THREE.Fog(spec.background || "#f2ece1", 8, 22);

const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
pmrem.dispose();

const camera = new THREE.PerspectiveCamera(
  spec.camera?.fov || 36,
  window.innerWidth / window.innerHeight,
  0.1,
  60
);
camera.position.set(...(spec.camera?.position || [0, 1.85, 4.3]));

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(...(spec.camera?.target || [0, 0.85, 0]));
controls.enableDamping = !isSoftwareGl;
controls.dampingFactor = 0.08;
controls.minDistance = 1.4;
controls.maxDistance = 14;
controls.maxPolarAngle = Math.PI * 0.49;
controls.update();

// Studio miniature lighting
const hemi = new THREE.HemisphereLight("#fff8ed", "#a89279", 0.92);
scene.add(hemi);

const key = new THREE.DirectionalLight(spec.key_light_color || "#fff3de", 2.05);
key.position.set(4.2, 6.2, 3.6);
key.castShadow = !isSoftwareGl;
key.shadow.mapSize.set(1024, 1024);
key.shadow.camera.near = 1;
key.shadow.camera.far = 20;
key.shadow.camera.left = -4;
key.shadow.camera.right = 4;
key.shadow.camera.top = 4;
key.shadow.camera.bottom = -4;
key.shadow.bias = -0.0005;
key.shadow.normalBias = 0.025;
scene.add(key);

const rim = new THREE.DirectionalLight(spec.rim_light_color || "#bfd8f2", 0.88);
rim.position.set(-4.5, 3.4, -3.8);
scene.add(rim);

// Procedural thumbprint + woolly felt bump textures
function makeClayBumpTexture(seed = 7, wool = false) {
  const size = 256;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const g = c.getContext("2d");
  const img = g.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const v = (y / size) * Math.PI * 2;
      let val = 128;
      if (wool) {
        const curlA = Math.sin(u * 8 + Math.cos(v * 6 + seed)) * Math.cos(v * 8 + Math.sin(u * 6 - seed));
        const curlB = Math.sin(u * 17 - v * 13 + seed * 2) * 0.5 + 0.5;
        const fiber = Math.abs(Math.sin(x * 19.3 + y * 31.7 + seed)) * 0.35;
        val = Math.round(Math.min(1, Math.max(0, 0.38 + curlA * 0.28 + curlB * 0.22 + fiber * 0.32)) * 255);
      } else {
        const dx = x / size - 0.52;
        const dy = y / size - 0.48;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const ridge = Math.sin(dist * 92 + Math.sin(u * 2 + seed) * 1.4 + Math.cos(v * 2) * 1.1) * 0.5 + 0.5;
        const smudge = Math.sin(u * 3 + seed) * Math.cos(v * 4 - seed) * 0.25 + 0.5;
        const grain = (Math.sin(x * 12.9898 + y * 78.233 + seed) * 43758.5453) % 1;
        val = Math.round((ridge * 0.45 + smudge * 0.4 + Math.abs(grain) * 0.15) * 255);
      }
      const idx = (y * size + x) * 4;
      img.data[idx] = val;
      img.data[idx + 1] = val;
      img.data[idx + 2] = val;
      img.data[idx + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(wool ? 4 : 2, wool ? 4 : 2);
  return tex;
}

const clayBump = makeClayBumpTexture(11, false);
const woolBump = makeClayBumpTexture(29, true);

const tableMat = new THREE.MeshStandardMaterial({
  color: spec.table_color || "#cbb79c",
  roughness: 0.92,
  metalness: 0,
  bumpMap: clayBump,
  bumpScale: 0.008,
});
const plinth = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 3.35, 0.28, 48), tableMat);
plinth.position.y = -0.14;
plinth.receiveShadow = true;
scene.add(plinth);

const floor = new THREE.Mesh(
  new THREE.CircleGeometry(18, 48),
  new THREE.MeshStandardMaterial({ color: spec.background || "#f2ece1", roughness: 1 })
);
floor.rotation.x = -Math.PI / 2;
floor.position.y = -0.28;
floor.receiveShadow = true;
scene.add(floor);

function buildPartGeometry(part, seedIdx) {
  let geom;
  const seg = part.fuzzy ? 38 : 30;
  const rings = part.fuzzy ? 28 : 22;
  switch (part.shape) {
    case "sphere":
    case "ellipsoid":
      geom = new THREE.SphereGeometry(0.5, seg, rings);
      break;
    case "capsule":
      geom = new THREE.CapsuleGeometry(0.32, 0.56, part.fuzzy ? 16 : 12, seg);
      break;
    case "cylinder":
      geom = new THREE.CylinderGeometry(0.45, 0.48, 1, 26, 6);
      break;
    case "cone":
      geom = new THREE.ConeGeometry(0.48, 1, 26, 6);
      break;
    case "torus":
      geom = new THREE.TorusGeometry(0.4, 0.16, 16, 36);
      break;
    case "roundedBox":
    default:
      geom = new THREE.BoxGeometry(1, 1, 1, 10, 10, 10);
      break;
  }

  // Hand-sculpted clay wobble OR soft wool curls + crease AO
  const pos = geom.attributes.position;
  const nrm = geom.attributes.normal;
  const baseColor = new THREE.Color(part.color || "#d46a3e");
  const colors = new Float32Array(pos.count * 3);
  let minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (part.fuzzy && !part.glossy && nrm) {
      const f = part.fuzziness || 0.85;
      const tuftA = Math.abs(Math.sin(x * 16 + seedIdx * 1.3) * Math.cos(y * 15 - seedIdx * 0.7) * Math.sin(z * 16 + seedIdx));
      const tuftB = Math.abs(Math.sin((x + z) * 23 - y * 19 + seedIdx));
      const disp = (tuftA * 0.044 + tuftB * 0.024) * f;
      pos.setXYZ(i, x + nrm.getX(i) * disp, y + nrm.getY(i) * disp, z + nrm.getZ(i) * disp);
    } else if (!part.glossy) {
      const n = Math.sin(x * 7.1 + seedIdx * 1.9) * Math.cos(y * 6.3 - seedIdx) * Math.sin(z * 6.7 + seedIdx * 0.7);
      const amt = 0.016;
      pos.setXYZ(i, x + n * amt, y + n * amt, z + n * amt);
    }
    const cy = pos.getY(i);
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
  }
  const span = Math.max(0.001, maxY - minY);
  for (let i = 0; i < pos.count; i++) {
    const normY = (pos.getY(i) - minY) / span;
    const ao = part.glossy ? 1 : part.fuzzy ? 0.78 + 0.22 * Math.min(1, Math.max(0, normY)) : 0.72 + 0.28 * Math.min(1, Math.max(0, normY));
    colors[i * 3] = baseColor.r * ao;
    colors[i * 3 + 1] = baseColor.g * ao;
    colors[i * 3 + 2] = baseColor.b * ao;
  }
  geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geom.computeVertexNormals();
  return geom;
}

const root = new THREE.Group();
scene.add(root);
const nodes = new Map();
const items = [];

spec.parts.forEach((part, idx) => {
  const pivot = new THREE.Group();
  pivot.name = part.id;
  pivot.position.set(...(part.position || [0, 0.5, 0]));
  pivot.rotation.set(...(part.rotation || [0, 0, 0]));

  const geom = buildPartGeometry(part, idx + 1);
  const sheenCol = new THREE.Color(part.color || "#fff7eb").lerp(new THREE.Color("#fff9ef"), 0.65);
  const mat = new THREE.MeshPhysicalMaterial({
    vertexColors: true,
    roughness: part.glossy ? 0.1 : part.roughness ?? (part.fuzzy ? 0.94 : 0.86),
    metalness: 0,
    clearcoat: part.glossy ? 0.92 : 0.03,
    clearcoatRoughness: part.glossy ? 0.08 : 0.7,
    sheen: part.fuzzy ? 0.92 : 0,
    sheenRoughness: part.fuzzy ? 0.7 : 1,
    sheenColor: sheenCol,
    bumpMap: part.glossy ? null : part.fuzzy ? woolBump : clayBump,
    bumpScale: part.glossy ? 0 : part.fuzzy ? 0.028 : 0.014,
  });

  const mesh = new THREE.Mesh(geom, mat);
  mesh.scale.set(...(part.scale || [0.5, 0.5, 0.5]));
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  pivot.add(mesh);

  const entry = {
    part,
    idx,
    pivot,
    mesh,
    basePos: pivot.position.clone(),
    baseRot: pivot.rotation.clone(),
    baseScale: mesh.scale.clone(),
  };
  nodes.set(part.id, entry);
  items.push(entry);
});

for (const entry of items) {
  const parentEntry = entry.part.parent ? nodes.get(entry.part.parent) : null;
  (parentEntry ? parentEntry.pivot : root).add(entry.pivot);
}

let playing = true;
let simTime = 0;
let fps = spec.fps || 12;
let boil = spec.boil_intensity ?? 0.45;
let speed = 1;
const duration = spec.duration_sec || 4;
let lastNow = performance.now();

const selFps = document.getElementById("sel-fps");
const rngBoil = document.getElementById("rng-boil");
const rngSpeed = document.getElementById("rng-speed");
const btnPlay = document.getElementById("btn-play");
selFps.value = String([6, 8, 12, 24].includes(fps) ? fps : 12);
rngBoil.value = String(boil);

function hashJitter(seed) {
  const v = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return (v - Math.floor(v)) * 2 - 1;
}

function applyAnimChannel(a, steppedTime, w, pivot, mesh, baseScale) {
  if (!a || !a.type || a.type === "none") return;
  const spd = a.speed || 1;
  const t = steppedTime * w * spd + (a.phase || 0);
  const s = Math.sin(t);
  const amp = a.amplitude || 0;

  if (a.type === "breathe") {
    const d = 1 + s * amp;
    mesh.scale.set(mesh.scale.x * d, mesh.scale.y * (1 + s * amp * 1.15), mesh.scale.z * d);
  } else if (a.type === "bob") {
    pivot.position.y += s * amp;
  } else if (a.type === "hop") {
    const h = Math.abs(s);
    pivot.position.y += h * amp;
    const sq = 0.9 + 0.18 * h;
    mesh.scale.y *= sq;
    mesh.scale.x /= Math.sqrt(sq);
    mesh.scale.z /= Math.sqrt(sq);
  } else if (a.type === "sway" || a.type === "tilt" || a.type === "wave") {
    pivot.rotation[a.axis || "z"] += s * amp;
  } else if (a.type === "spin") {
    pivot.rotation[a.axis || "y"] += t;
  } else if (a.type === "squash") {
    const sq = s * amp;
    mesh.scale.set(mesh.scale.x * (1 - sq * 0.5), mesh.scale.y * (1 + sq), mesh.scale.z * (1 - sq * 0.5));
  } else if (a.type === "pulse") {
    mesh.scale.multiplyScalar(1 + s * amp);
  } else if (a.type === "orbit") {
    pivot.position.x += Math.cos(t) * amp;
    pivot.position.z += Math.sin(t) * amp;
  } else if (a.type === "waddle") {
    const step = Math.abs(Math.sin(t * 2));
    pivot.rotation.z += s * amp;
    pivot.rotation.y += Math.cos(t) * amp * 0.45;
    pivot.position.y += step * amp * 0.55;
    pivot.position.x += s * amp * 0.4;
  } else if (a.type === "jaunt") {
    const hop = Math.abs(Math.sin(t * 2));
    pivot.position.x += Math.sin(t) * amp * 1.1;
    pivot.position.z += Math.sin(t * 2) * amp * 0.55;
    pivot.position.y += hop * amp * 0.45;
    pivot.rotation.y += Math.cos(t) * amp * 0.6;
  } else if (a.type === "dance") {
    const bounce = Math.abs(Math.sin(t * 2));
    pivot.position.y += bounce * amp * 0.5;
    pivot.rotation.y += s * amp * 0.85;
    pivot.rotation.z += Math.cos(t * 2) * amp * 0.35;
  } else if (a.type === "blink") {
    const cyc = ((t / (Math.PI * 2)) % 1 + 1) % 1;
    const close = cyc > 0.88 && cyc < 0.96 ? 0.12 : 1;
    mesh.scale.y = baseScale.y * close;
  } else if (a.type === "wiggle") {
    pivot.rotation[a.axis || "z"] += (Math.sin(t * 2) * 0.68 + Math.sin(t * 3) * 0.32) * amp;
  } else if (a.type === "strut") {
    pivot.rotation.x += s * amp;
    pivot.position.y += Math.max(0, -s) * amp * 0.18;
  }
}

function applyPose(timeSec) {
  const frameIdx = Math.floor(timeSec * fps);
  const steppedTime = frameIdx / fps;
  const w = (Math.PI * 2) / duration;

  for (const item of items) {
    const { part, idx, pivot, mesh, basePos, baseRot, baseScale } = item;

    pivot.position.copy(basePos);
    pivot.rotation.copy(baseRot);
    mesh.scale.copy(baseScale);

    applyAnimChannel(part.animation, steppedTime, w, pivot, mesh, baseScale);
    if (part.secondary_animation) {
      applyAnimChannel(part.secondary_animation, steppedTime, w, pivot, mesh, baseScale);
    }

    // Subtle stop-motion hand-touched surface boil (stepped per frame)
    if (!part.glossy && boil > 0) {
      const j = boil * 0.012;
      pivot.position.x += hashJitter(frameIdx * 13 + idx * 3.1) * j;
      pivot.position.y += hashJitter(frameIdx * 17 + idx * 5.7) * j * 0.65;
      pivot.rotation.z += hashJitter(frameIdx * 19 + idx * 7.3) * boil * 0.016;
    }
  }

  metaEl.textContent =
    items.length + " clay parts · " + fps + " fps (on twos) · frame " + (frameIdx % Math.max(1, Math.round(duration * fps)) + 1) + "/" + Math.max(1, Math.round(duration * fps));
}

const _expV = new THREE.Vector3();
function exportOBJ() {
  root.updateMatrixWorld(true);
  const lines = ["# Exported from ShimShimma Claymation viewer (" + (spec.title || "scene") + ")"];
  let offset = 1;
  for (const item of items) {
    lines.push("o " + item.part.id);
    const pos = item.mesh.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      _expV.fromBufferAttribute(pos, i).applyMatrix4(item.mesh.matrixWorld);
      lines.push("v " + _expV.x.toFixed(4) + " " + _expV.y.toFixed(4) + " " + _expV.z.toFixed(4));
    }
    const index = item.mesh.geometry.index;
    if (index) {
      for (let i = 0; i < index.count; i += 3) {
        lines.push("f " + (index.getX(i) + offset) + " " + (index.getX(i + 1) + offset) + " " + (index.getX(i + 2) + offset));
      }
    } else {
      for (let i = 0; i < pos.count; i += 3) {
        lines.push("f " + (i + offset) + " " + (i + 1 + offset) + " " + (i + 2 + offset));
      }
    }
    offset += pos.count;
  }
  downloadBlob(lines.join("\\n"), "claymation-model.obj", "text/plain");
}

btnPlay.addEventListener("click", () => {
  playing = !playing;
  btnPlay.textContent = playing ? "Pause" : "Play";
  lastNow = performance.now();
});
document.getElementById("btn-prev").addEventListener("click", () => {
  playing = false;
  btnPlay.textContent = "Play";
  simTime = Math.max(0, simTime - 1 / fps);
  applyPose(simTime);
});
document.getElementById("btn-next").addEventListener("click", () => {
  playing = false;
  btnPlay.textContent = "Play";
  simTime += 1 / fps;
  applyPose(simTime);
});
selFps.addEventListener("change", (e) => {
  fps = Number(e.target.value) || 12;
  applyPose(simTime);
});
rngBoil.addEventListener("input", (e) => {
  boil = Number(e.target.value) || 0;
  applyPose(simTime);
});
rngSpeed.addEventListener("input", (e) => {
  speed = Number(e.target.value) || 1;
});
document.getElementById("btn-reset").addEventListener("click", () => {
  camera.position.set(...(spec.camera?.position || [0, 1.85, 4.3]));
  controls.target.set(...(spec.camera?.target || [0, 0.85, 0]));
  controls.update();
});
document.getElementById("btn-obj").addEventListener("click", exportOBJ);

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

let frameId = 0;
function afterDraw(cb) {
  const gl = renderer.getContext();
  if (!gl || typeof gl.fenceSync !== "function") {
    frameId = window.setTimeout(cb, 80);
    return;
  }
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const poll = () => {
    const st = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
    if (st === gl.UNSIGNALED) {
      frameId = window.setTimeout(poll, 5);
    } else {
      if (sync) gl.deleteSync(sync);
      frameId = window.setTimeout(cb, 80);
    }
  };
  frameId = window.setTimeout(poll, 5);
}

applyPose(0);
function tick() {
  const now = performance.now();
  const dt = Math.min(0.15, (now - lastNow) / 1000);
  lastNow = now;
  if (playing) {
    simTime += dt * speed;
    applyPose(simTime);
  }
  controls.update();
  renderer.render(scene, camera);
  if (isSoftwareGl) afterDraw(tick);
  else frameId = requestAnimationFrame(tick);
}
tick();
</script>
</body>
</html>
`;
}

function buildModelOutputs(scene, animationPrompt) {
  const html = buildInteractiveHtmlViewer(scene, animationPrompt);
  const moduleSrc = buildClayModuleSource(scene);
  return [
    {
      name: "claymation-model.html",
      mime_type: "text/html",
      inline_value: html,
    },
    {
      name: "claymation-scene.json",
      mime_type: "application/json",
      inline_value: scene,
    },
    {
      name: "claymation-module.mjs",
      mime_type: "text/javascript",
      inline_value: moduleSrc,
    },
  ];
}

export async function ready(ctx) {
  const hasKey = Boolean(ctx?.secrets?.OPENROUTER_API_KEY);
  ctx?.log?.(
    hasKey
      ? "claymation ready: OPENROUTER_API_KEY configured for vision generation."
      : "claymation ready in spec mode (set OPENROUTER_API_KEY to enable vision generation via OpenRouter).",
  );
  return {
    ready: true,
    summary: hasKey
      ? "Claymation shim ready with OpenRouter vision + fournarin/claymation builder."
      : "Claymation shim ready (skill_guide & build_model active; set OPENROUTER_API_KEY for generate_model).",
    checks: [
      {
        name: "claymation_skill",
        ok: true,
        detail: `${SKILL_INSTALL_CMD} / ${NPM_INSTALL_CMD}`,
      },
      {
        name: "openrouter_api_key",
        ok: hasKey,
        detail: hasKey
          ? "OPENROUTER_API_KEY configured for OpenRouter vision calls."
          : "Missing OPENROUTER_API_KEY — generate_model requires it; build_model and skill_guide work without a key.",
      },
    ],
  };
}

export async function run(input, ctx) {
  const task = String(input?.task ?? "skill_guide").trim();
  const params = input?.params && typeof input.params === "object" ? input.params : {};

  if (task === "skill_guide") {
    const guide = {
      skill: SKILL_REPO,
      skill_install_cmd: SKILL_INSTALL_CMD,
      npm_install_cmd: NPM_INSTALL_CMD,
      openrouter_configured: Boolean(ctx?.secrets?.OPENROUTER_API_KEY),
      recommended_vision_models: RECOMMENDED_VISION_MODELS,
      look_rules: CLAYMATION_LOOK_RULES,
      mcp_workflow: [
        "1. Call upload_file with the user's reference picture to receive an image_artifact_id (art_...).",
        "2. Call submit_task({ shim: 'claymation', task: 'generate_model', inputs: { image_artifact_id, animation_prompt } }).",
        "3. Call get_result(job_id) to download claymation-model.html, claymation-scene.json, and claymation-module.mjs.",
        "4. Or author scene_spec with a coding agent after running `npx skills add fournarin/claymation` and call build_model directly (no API key needed).",
      ],
      scene_schema: {
        required: ["title", "parts"],
        shapes: Array.from(ALLOWED_SHAPES),
        animations: Array.from(ALLOWED_ANIMS),
        axes: Array.from(ALLOWED_AXES),
        max_parts: MAX_PARTS,
      },
    };
    return {
      status: "succeeded",
      summary: `Claymation skill guide (${SKILL_REPO})`,
      outputs: [
        {
          name: "claymation-skill-guide.json",
          mime_type: "application/json",
          inline_value: guide,
        },
      ],
      metrics: { shapes: ALLOWED_SHAPES.size, animations: ALLOWED_ANIMS.size },
    };
  }

  if (task === "build_model") {
    if (!params.scene_spec || typeof params.scene_spec !== "object") {
      return {
        status: "failed",
        summary: "Missing required object 'scene_spec'.",
        outputs: [],
      };
    }
    const scene = normalizeSceneSpec(params.scene_spec, {
      animation_prompt: params.animation_prompt,
    });
    if (scene.parts.length === 0) {
      return {
        status: "failed",
        summary: "scene_spec.parts must include at least one clay primitive.",
        outputs: [],
      };
    }
    const outputs = buildModelOutputs(scene, params.animation_prompt || scene.description);
    return {
      status: "succeeded",
      summary: `Built claymation model "${scene.title}" (${scene.parts.length} parts, ${scene.fps} fps)`,
      outputs,
      metrics: {
        part_count: scene.parts.length,
        fps: scene.fps,
        duration_sec: scene.duration_sec,
        skill: SKILL_REPO,
      },
    };
  }

  if (task === "generate_model") {
    const animationPrompt = String(params.animation_prompt ?? "").trim();
    if (animationPrompt.length < 3) {
      return {
        status: "failed",
        summary: "Missing required 'animation_prompt' (at least 3 characters).",
        outputs: [],
      };
    }

    const apiKey = String(ctx?.secrets?.OPENROUTER_API_KEY ?? "").trim();
    if (!apiKey) {
      return {
        status: "failed",
        summary:
          "OPENROUTER_API_KEY is not configured. Set OPENROUTER_API_KEY in server secrets, or use claymation.build_model with a scene_spec JSON from npx skills add fournarin/claymation.",
        outputs: [],
      };
    }

    const model = String(params.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;

    let resolvedImageUrl = null;
    if (typeof params.image_data_url === "string" && params.image_data_url.trim()) {
      if (!isValidImageDataUrl(params.image_data_url)) {
        return {
          status: "failed",
          summary: "Invalid image_data_url. Provide a base64 PNG, JPEG, WebP, or GIF data URL.",
          outputs: [],
        };
      }
      resolvedImageUrl = params.image_data_url.trim();
    } else if (typeof params.image_url === "string" && params.image_url.trim()) {
      if (!isSafeHttpsUrl(params.image_url)) {
        return {
          status: "failed",
          summary: "image_url must be a valid public https:// URL.",
          outputs: [],
        };
      }
      resolvedImageUrl = params.image_url.trim();
    }

    const styleNotes = typeof params.style_notes === "string" ? params.style_notes.trim() : "";
    const fps = Math.round(clampNum(params.fps, 4, 24, 12));
    const durationSec = clampNum(params.duration_sec, 1, 16, 4);
    const boilIntensity = clampNum(params.boil_intensity, 0, 1, 0.45);
    const maxTokens = Math.round(clampNum(params.max_tokens, 512, 8192, 4096));

    const userParts = [
      {
        type: "text",
        text: [
          `Animation request: ${animationPrompt}`,
          styleNotes ? `Style notes: ${styleNotes}` : "",
          `Target timing: ${fps} fps (stop-motion on twos), ${durationSec}s loop, boil_intensity ${boilIntensity}.`,
          resolvedImageUrl
            ? "Sculpt the main subject seen in the attached reference picture as a charming procedural stop-motion claymation model."
            : "No reference picture was attached; sculpt a fitting miniature claymation model from the description alone.",
          "Return ONLY the raw JSON scene specification.",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ];

    if (resolvedImageUrl) {
      userParts.push({
        type: "image_url",
        image_url: { url: resolvedImageUrl },
      });
    }

    ctx?.log?.(
      `Calling OpenRouter model '${model}' (${resolvedImageUrl ? "with reference image" : "text-only"}).`,
    );

    const resp = await ctx.fetch(OPENROUTER_CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "ShimShimma Claymation",
      },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        max_tokens: maxTokens,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: CLAYMATION_SYSTEM_PROMPT },
          { role: "user", content: userParts },
        ],
      }),
    });

    if (!resp.ok) {
      const errBody = await resp.text();
      return {
        status: "failed",
        summary: `OpenRouter HTTP ${resp.status}: ${errBody.slice(0, 180)}`,
        outputs: [],
      };
    }

    const body = await resp.json();
    const content = body?.choices?.[0]?.message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
          : "";
    const parsedScene = extractJsonObject(text);
    if (!parsedScene || typeof parsedScene !== "object") {
      return {
        status: "failed",
        summary: "OpenRouter did not return a valid claymation JSON scene specification.",
        outputs: [],
      };
    }

    const scene = normalizeSceneSpec(parsedScene, {
      animation_prompt: animationPrompt,
      fps,
      duration_sec: durationSec,
      boil_intensity: boilIntensity,
    });
    if (scene.parts.length === 0) {
      return {
        status: "failed",
        summary: "Generated claymation scene contained zero valid parts.",
        outputs: [],
      };
    }

    const modelUsed = typeof body?.model === "string" && body.model ? body.model : model;
    const usage = body?.usage && typeof body.usage === "object" ? body.usage : {};
    const outputs = buildModelOutputs(scene, animationPrompt);

    return {
      status: "succeeded",
      summary: `Generated "${scene.title}" (${scene.parts.length} parts, ${scene.fps} fps) via ${modelUsed}`,
      outputs,
      metrics: {
        model_used: modelUsed,
        part_count: scene.parts.length,
        fps: scene.fps,
        duration_sec: scene.duration_sec,
        prompt_tokens: usage.prompt_tokens ?? 0,
        completion_tokens: usage.completion_tokens ?? 0,
        cost_usd: usage.cost ?? null,
        skill: SKILL_REPO,
      },
    };
  }

  return {
    status: "failed",
    summary: `Unknown claymation task '${task}'. Valid tasks: generate_model, build_model, skill_guide.`,
    outputs: [],
  };
}
$code$,
    updated_at = now()
WHERE tenant_id = 'default' AND shim_version_id = 'claymation@1.0.0';

UPDATE public.shim_versions
SET baseline_sha256 = '55d477c8da07f80db3dca30e6312859bb0ef2343080523adede7b80fd325c278',
    zip_sha256 = '55d477c8da07f80db3dca30e6312859bb0ef2343080523adede7b80fd325c278',
    modified_at = now()
WHERE tenant_id = 'default' AND shim_version_id = 'claymation@1.0.0';


-- Flattened source: 20270101035800_update_delegate_mcp_route.sql
-- Update delegate@1.0.0 manifest (Remote MCP route moved from /api/mcp to /mcp)
UPDATE public.shim_versions
SET manifest_json = $json$
{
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
      "registration_note": "Clients connect via Remote MCP (/mcp) with OAuth 2.1 + PKCE (and optional Amazon Cognito RBAC). Each registration gets a memorable two-word alias (e.g. gemini-fuzzy-ferret) and roles ('consumer', 'provider', or 'both') are managed in Postgres and Settings."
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
      "2. Call MCP submit_task for delegate@1.0.0 task 'delegate_task' (or 'delegate_fanout') with target_client_id (a specific aliased client or family like 'gemini'), capability ('skill', 'flow', 'tool', or 'text_prompt'), prompt, and optional action_type, target_action, action_inputs, and execution_mode ('passthrough' for remote skills/flows).",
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
            "description": "Target chat ID or family (e.g. 'gemini', 'gemini-fuzzy-ferret', 'muse', 'quick', 'codex', 'claude')."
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
            "description": "List of target chat IDs or families (e.g. ['gemini', 'muse', 'claude'])."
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
}
$json$::jsonb,
    modified_at = now()
WHERE tenant_id = 'default' AND shim_version_id = 'delegate@1.0.0';


-- Flattened source: 20270101050000_add_ioc_runs.sql
-- Durable MCP IoC state. The shim runtime owns all reads and writes; RLS is
-- enabled so this state never becomes a client-side Postgres surface.
CREATE TABLE IF NOT EXISTS public.ioc_runs (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  client_id TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES public.jobs(job_id) ON DELETE CASCADE,
  shim_name TEXT NOT NULL,
  shim_version_id TEXT NOT NULL REFERENCES public.shim_versions(shim_version_id),
  task_name TEXT NOT NULL,
  namespace TEXT NOT NULL DEFAULT 'demo',
  ai_mode TEXT NOT NULL CHECK (ai_mode IN ('api', 'custom_ai')),
  status TEXT NOT NULL CHECK (status IN ('WAITING_AI', 'RUNNING', 'DONE', 'FAILED')),
  step_token TEXT,
  resume_lease_until TIMESTAMPTZ,
  input_json JSONB NOT NULL,
  answers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ticket_json JSONB,
  response_json JSONB,
  processed_tokens JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.ioc_runs ADD COLUMN IF NOT EXISTS resume_lease_until TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.ioc_deltas (
  run_id TEXT NOT NULL REFERENCES public.ioc_runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  step_token TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('run_started', 'ticket_issued', 'ai_submit', 'complete', 'failed')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_ioc_runs_client_updated
  ON public.ioc_runs (tenant_id, client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ioc_runs_status_updated
  ON public.ioc_runs (tenant_id, status, updated_at DESC);

ALTER TABLE public.ioc_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ioc_deltas ENABLE ROW LEVEL SECURITY;


-- Flattened source: 20270101050500_install_ioc_ai_routes.sql
-- Install AI routing declarations and the replay-aware Claymation entrypoint.
DO $$
DECLARE
  shim_name_value TEXT;
  ai_modes_value JSONB;
BEGIN
  FOR shim_name_value, ai_modes_value IN
    SELECT * FROM (VALUES
      ('openrouter', '{"ask_model":["api","custom_ai"],"compare_models":["api","custom_ai"]}'::jsonb),
      ('cloudflare-ai', '{"ask_model":["api","custom_ai"],"compare_models":["api","custom_ai"],"run_model":["api"]}'::jsonb),
      ('bedrock', '{"ask_model":["api","custom_ai"],"compare_models":["api","custom_ai"]}'::jsonb),
      ('claymation', '{"generate_model":["api","custom_ai"]}'::jsonb)
    ) AS mode_map(name, tasks)
  LOOP
    UPDATE public.shim_versions sv
    SET manifest_json = jsonb_set(sv.manifest_json, '{tasks}', (
      SELECT jsonb_agg(
        CASE WHEN ai_modes_value ? (task->>'name')
          THEN jsonb_set(task, '{ai_modes}', ai_modes_value->(task->>'name'), TRUE)
          ELSE task END
        ORDER BY ordinal
      )
      FROM jsonb_array_elements(sv.manifest_json->'tasks') WITH ORDINALITY AS entry(task, ordinal)
    ), TRUE)
    WHERE sv.shim_name = shim_name_value AND sv.status = 'published'
      AND sv.origin = 'builtin' AND COALESCE(sv.is_customized, FALSE) = FALSE;
  END LOOP;
END $$;

UPDATE public.shim_bundles sb
SET source_code = $ioc_claymation$const SKILL_REPO = "fournarin/claymation";
const SKILL_INSTALL_CMD = "npx skills add fournarin/claymation";
const NPM_INSTALL_CMD = "npm install claymation three@0.188.0";
const DEFAULT_MODEL = "google/gemma-3-27b-it:free";
const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const ALLOWED_SHAPES = new Set([
  "sphere",
  "ellipsoid",
  "capsule",
  "cylinder",
  "roundedBox",
  "torus",
  "cone",
]);
const ALLOWED_ANIMS = new Set([
  "none",
  "breathe",
  "bob",
  "sway",
  "tilt",
  "spin",
  "hop",
  "wave",
  "squash",
  "pulse",
  "orbit",
  "waddle",
  "jaunt",
  "dance",
  "blink",
  "wiggle",
  "strut",
]);
const ALLOWED_AXES = new Set(["x", "y", "z"]);
const MAX_PARTS = 64;

const RECOMMENDED_VISION_MODELS = [
  { id: "google/gemma-3-27b-it:free", note: "Default multimodal option on OpenRouter (subject to rate limits)." },
  { id: "google/gemini-2.5-flash", note: "Fast, strong spatial vision for structured 3D clay JSON." },
  { id: "openai/gpt-4o-mini", note: "Low-cost vision model with reliable JSON formatting." },
  { id: "anthropic/claude-sonnet-4", note: "High-detail sculpting and hierarchical rigging." },
];

const CLAYMATION_LOOK_RULES = [
  "Build every object procedurally from soft rounded SDF-style clay primitives (sphere, ellipsoid, capsule, cylinder, roundedBox, torus, cone) with smooth blends.",
  "Use warm matte plasticine shading (roughness 0.78-0.92) with subtle procedural thumbprint/fingerprint bump textures and smudge variation.",
  "Keep only wet/glassy accents (eyes, noses, buttons, raindrops) glossy (clearcoat + low roughness).",
  "Darken undersides and contact creases to emulate baked ambient occlusion from pressing physical clay pieces together.",
  "Animate on twos (12 fps) with subtle frame-stepped surface boil so puppets feel touched by hand between shots.",
  "Frame like a macro tabletop miniature: warm key light with soft shadows, cool rim light, matte paper sweep backdrop, and gentle wood/cardboard plinth.",
];

const CLAYMATION_SYSTEM_PROMPT = [
  "You are a stop-motion claymation sculptor and Three.js director trained on the fournarin/claymation skill (npx skills add fournarin/claymation).",
  "Look carefully at the user's reference picture (if provided) and animation description.",
  "Design a charming, recognizable, stylized miniature clay puppet or scene using ONLY procedural clay primitives.",
  "Return ONLY valid JSON (no markdown fences, no commentary) matching this exact schema:",
  JSON.stringify({
    title: "Short title (2-5 words)",
    description: "One-sentence description of the clay model and loop",
    background: "#f2ece1",
    table_color: "#cbb79c",
    key_light_color: "#fff3de",
    rim_light_color: "#bfd8f2",
    fps: 12,
    duration_sec: 4,
    boil_intensity: 0.45,
    camera: { position: [0, 1.85, 4.3], target: [0, 0.85, 0], fov: 36 },
    parts: [
      {
        id: "body",
        shape: "ellipsoid",
        color: "#d46a3e",
        position: [0, 0.6, 0],
        rotation: [0, 0, 0],
        scale: [0.7, 0.6, 0.7],
        glossy: false,
        roughness: 0.86,
        smooth_blend: 0.14,
        parent: null,
        animation: {
          type: "breathe",
          axis: "y",
          amplitude: 0.06,
          speed: 1,
          phase: 0,
        },
      },
    ],
  }),
  "Sculpting rules:",
  "- Allowed shapes: sphere, ellipsoid, capsule, cylinder, roundedBox, torus, cone.",
  "- Allowed animation.type values: none, breathe, bob, sway, tilt, spin, hop, wave, squash, pulse, orbit, waddle, jaunt, dance, blink, wiggle, strut.",
  "- Allowed animation.axis values: x, y, z.",
  "- Optional secondary_animation on any part lets a limb or body combine two motions (e.g., body 'jaunt' + 'dance', eyes 'blink', ears 'wiggle', legs 'strut').",
  "- Include 10 to 48 thoughtfully proportioned parts with parent hierarchy (e.g., root rig, torso, head, snout, cheeks, eyes, ears, horns, tufts, arms, legs, tail, props) so limbs move coherently.",
  "- Ground the base/feet near y=0 on the tabletop plinth (table surface sits at y=0).",
  "- Match the dominant colors and silhouette of the reference picture using rich matte clay hex colors (#RRGGBB).",
  "- Mark eyes, shiny buttons, glasses lenses, or wet noses with glossy: true; mark wool fleece, fur cuffs, fluffy hair, or plush accents with fuzzy: true.",
  "- Ensure the animation loop smoothly completes whole cycles within duration_sec.",
].join("\n");

function clampNum(val, min, max, fallback) {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function safeHex(val, fallback) {
  if (typeof val === "string" && /^#[0-9a-fA-F]{6}$/.test(val.trim())) {
    return val.trim().toLowerCase();
  }
  return fallback;
}

function safeId(val, fallback) {
  const clean = String(val ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return clean || fallback;
}

function safeVec3(val, fallback, min, max) {
  if (!Array.isArray(val) || val.length < 3) return fallback;
  return [
    clampNum(val[0], min, max, fallback[0]),
    clampNum(val[1], min, max, fallback[1]),
    clampNum(val[2], min, max, fallback[2]),
  ];
}

function safeJsonForHtmlScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isValidImageDataUrl(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed);
}

function isSafeHttpsUrl(raw) {
  if (typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function normalizeSceneSpec(rawSpec, overrides = {}) {
  const spec = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
  const rawParts = Array.isArray(spec.parts) ? spec.parts : [];
  const usedIds = new Set();
  const parts = [];

  for (let i = 0; i < rawParts.length && parts.length < MAX_PARTS; i++) {
    const p = rawParts[i];
    if (!p || typeof p !== "object") continue;
    let id = safeId(p.id || p.name, `part_${i + 1}`);
    while (usedIds.has(id)) {
      id = `${id}_${i + 1}`.slice(0, 48);
    }
    usedIds.add(id);

    const rawShape = String(p.shape || "sphere").trim();
    const shape = ALLOWED_SHAPES.has(rawShape) ? rawShape : "sphere";
    const glossy = Boolean(p.glossy);
    const fuzzy = !glossy && Boolean(p.fuzzy);
    const fuzziness = fuzzy ? Number(clampNum(p.fuzziness, 0.1, 1, 0.85).toFixed(2)) : 0;
    const normalizeAnim = (raw) => {
      const a = raw && typeof raw === "object" ? raw : {};
      const typeRaw = String(a.type || "none").trim().toLowerCase();
      const type = ALLOWED_ANIMS.has(typeRaw) ? typeRaw : "none";
      const axRaw = String(a.axis || "y").trim().toLowerCase();
      const ax = ALLOWED_AXES.has(axRaw) ? axRaw : "y";
      return {
        type,
        axis: ax,
        amplitude: clampNum(a.amplitude, 0, 2, type === "none" ? 0 : 0.12),
        speed: clampNum(a.speed, 0.25, 6, 1),
        phase: clampNum(a.phase, -Math.PI * 2, Math.PI * 2, 0),
      };
    };
    const animation = normalizeAnim(p.animation);
    const secondaryAnimation =
      p.secondary_animation && typeof p.secondary_animation === "object"
        ? normalizeAnim(p.secondary_animation)
        : null;

    parts.push({
      id,
      shape,
      color: safeHex(p.color, "#d46a3e"),
      position: safeVec3(p.position, [0, 0.5, 0], -12, 12),
      rotation: safeVec3(p.rotation, [0, 0, 0], -Math.PI * 2, Math.PI * 2),
      scale: safeVec3(p.scale, [0.5, 0.5, 0.5], 0.03, 8),
      glossy,
      fuzzy,
      fuzziness,
      roughness: clampNum(p.roughness, 0.05, 1, glossy ? 0.12 : fuzzy ? 0.94 : 0.86),
      smooth_blend: clampNum(p.smooth_blend, 0, 0.5, 0.12),
      parent: typeof p.parent === "string" && p.parent.trim() ? safeId(p.parent, "") : null,
      animation,
      ...(secondaryAnimation && secondaryAnimation.type !== "none"
        ? { secondary_animation: secondaryAnimation }
        : {}),
    });
  }

  // Ensure parent references point to existing earlier/declared part IDs (no self-cycles).
  const validIds = new Set(parts.map((p) => p.id));
  for (const part of parts) {
    if (part.parent && (part.parent === part.id || !validIds.has(part.parent))) {
      part.parent = null;
    }
  }

  const cam = spec.camera && typeof spec.camera === "object" ? spec.camera : {};
  const title = String(spec.title || "Claymation Scene").trim().slice(0, 80) || "Claymation Scene";
  const description = String(
    spec.description || overrides.animation_prompt || "Procedural stop-motion claymation scene.",
  )
    .trim()
    .slice(0, 320);

  return {
    schema_version: "1.0",
    toolkit: SKILL_REPO,
    title,
    description,
    background: safeHex(spec.background, "#f2ece1"),
    table_color: safeHex(spec.table_color, "#cbb79c"),
    key_light_color: safeHex(spec.key_light_color, "#fff3de"),
    rim_light_color: safeHex(spec.rim_light_color, "#bfd8f2"),
    fps: Math.round(clampNum(overrides.fps ?? spec.fps, 4, 24, 12)),
    duration_sec: Number(clampNum(overrides.duration_sec ?? spec.duration_sec, 1, 16, 4).toFixed(2)),
    boil_intensity: Number(
      clampNum(overrides.boil_intensity ?? spec.boil_intensity, 0, 1, 0.45).toFixed(2),
    ),
    camera: {
      position: safeVec3(cam.position, [0, 1.85, 4.3], -20, 20),
      target: safeVec3(cam.target, [0, 0.85, 0], -10, 10),
      fov: Math.round(clampNum(cam.fov, 18, 70, 36)),
    },
    parts,
  };
}

function extractJsonObject(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    return null;
  }
}

function buildClayModuleSource(scene) {
  const jsonText = JSON.stringify(scene, null, 2);
  return [
    "// Generated by ShimShimma 'claymation' shim",
    `// Compatible with ${SKILL_INSTALL_CMD} (${NPM_INSTALL_CMD})`,
    `export const sceneSpec = ${jsonText};`,
    "",
    "export function createClaymationScene(THREE, opts = {}) {",
    "  const spec = opts.spec || sceneSpec;",
    "  const root = new THREE.Group();",
    "  root.name = spec.title || 'claymation-scene';",
    "  const nodes = new Map();",
    "  const animated = [];",
    "",
    "  function makeGeom(part) {",
    "    const seg = part.fuzzy ? 36 : 28;",
    "    const rings = part.fuzzy ? 28 : 22;",
    "    switch (part.shape) {",
    "      case 'sphere':",
    "      case 'ellipsoid':",
    "        return new THREE.SphereGeometry(0.5, seg, rings);",
    "      case 'capsule':",
    "        return new THREE.CapsuleGeometry(0.32, 0.56, part.fuzzy ? 16 : 12, seg);",
    "      case 'cylinder':",
    "        return new THREE.CylinderGeometry(0.45, 0.48, 1, 24);",
    "      case 'cone':",
    "        return new THREE.ConeGeometry(0.48, 1, 24);",
    "      case 'torus':",
    "        return new THREE.TorusGeometry(0.4, 0.16, 16, 32);",
    "      case 'roundedBox':",
    "      default:",
    "        return new THREE.BoxGeometry(1, 1, 1, 8, 8, 8);",
    "    }",
    "  }",
    "",
    "  function applyCreaseTint(geom, part, seedIdx) {",
    "    const pos = geom.attributes.position;",
    "    const nrm = geom.attributes.normal;",
    "    const base = new THREE.Color(part.color);",
    "    const colors = new Float32Array(pos.count * 3);",
    "    let minY = Infinity, maxY = -Infinity;",
    "    for (let i = 0; i < pos.count; i++) {",
    "      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);",
    "      if (part.fuzzy && !part.glossy && nrm) {",
    "        const f = part.fuzziness || 0.85;",
    "        const tuft = (Math.abs(Math.sin(x * 16 + seedIdx * 1.3) * Math.cos(y * 15 - seedIdx * 0.7) * Math.sin(z * 16 + seedIdx)) * 0.042 + Math.abs(Math.sin((x + z) * 23 - y * 19 + seedIdx)) * 0.024) * f;",
    "        pos.setXYZ(i, x + nrm.getX(i) * tuft, y + nrm.getY(i) * tuft, z + nrm.getZ(i) * tuft);",
    "      }",
    "      const cy = pos.getY(i);",
    "      if (cy < minY) minY = cy;",
    "      if (cy > maxY) maxY = cy;",
    "    }",
    "    const span = Math.max(0.001, maxY - minY);",
    "    for (let i = 0; i < pos.count; i++) {",
    "      const t = (pos.getY(i) - minY) / span;",
    "      const shade = part.glossy ? 1 : 0.74 + 0.26 * Math.min(1, Math.max(0, t));",
    "      colors[i * 3] = base.r * shade;",
    "      colors[i * 3 + 1] = base.g * shade;",
    "      colors[i * 3 + 2] = base.b * shade;",
    "    }",
    "    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));",
    "    geom.computeVertexNormals();",
    "  }",
    "",
    "  function applyAnimChannel(a, stepped, w, pivot, mesh, baseScale) {",
    "    if (!a || !a.type || a.type === 'none') return;",
    "    const spd = a.speed || 1;",
    "    const t = stepped * w * spd + (a.phase || 0);",
    "    const s = Math.sin(t);",
    "    const amp = a.amplitude || 0;",
    "    if (a.type === 'breathe') { const d = 1 + s * amp; mesh.scale.set(mesh.scale.x * d, mesh.scale.y * (1 + s * amp * 1.15), mesh.scale.z * d); }",
    "    else if (a.type === 'bob') { pivot.position.y += s * amp; }",
    "    else if (a.type === 'hop') { const h = Math.abs(s); pivot.position.y += h * amp; const sq = 1 - 0.14 * (1 - h); mesh.scale.y *= 0.9 + 0.18 * h; mesh.scale.x /= Math.sqrt(sq); mesh.scale.z /= Math.sqrt(sq); }",
    "    else if (a.type === 'sway' || a.type === 'tilt' || a.type === 'wave') { pivot.rotation[a.axis || 'z'] += s * amp; }",
    "    else if (a.type === 'spin') { pivot.rotation[a.axis || 'y'] += t; }",
    "    else if (a.type === 'squash') { const sq = s * amp; mesh.scale.set(mesh.scale.x * (1 - sq * 0.5), mesh.scale.y * (1 + sq), mesh.scale.z * (1 - sq * 0.5)); }",
    "    else if (a.type === 'pulse') { mesh.scale.multiplyScalar(1 + s * amp); }",
    "    else if (a.type === 'orbit') { pivot.position.x += Math.cos(t) * amp; pivot.position.z += Math.sin(t) * amp; }",
    "    else if (a.type === 'waddle') { const step = Math.abs(Math.sin(t * 2)); pivot.rotation.z += s * amp; pivot.rotation.y += Math.cos(t) * amp * 0.45; pivot.position.y += step * amp * 0.55; pivot.position.x += s * amp * 0.4; }",
    "    else if (a.type === 'jaunt') { const hop = Math.abs(Math.sin(t * 2)); pivot.position.x += Math.sin(t) * amp * 1.1; pivot.position.z += Math.sin(t * 2) * amp * 0.55; pivot.position.y += hop * amp * 0.45; pivot.rotation.y += Math.cos(t) * amp * 0.6; }",
    "    else if (a.type === 'dance') { const bounce = Math.abs(Math.sin(t * 2)); pivot.position.y += bounce * amp * 0.5; pivot.rotation.y += s * amp * 0.85; pivot.rotation.z += Math.cos(t * 2) * amp * 0.35; }",
    "    else if (a.type === 'blink') { const cyc = ((t / (Math.PI * 2)) % 1 + 1) % 1; const close = cyc > 0.88 && cyc < 0.96 ? 0.12 : 1; mesh.scale.y = baseScale.y * close; }",
    "    else if (a.type === 'wiggle') { pivot.rotation[a.axis || 'z'] += (Math.sin(t * 2) * 0.68 + Math.sin(t * 3) * 0.32) * amp; }",
    "    else if (a.type === 'strut') { pivot.rotation.x += s * amp; pivot.position.y += Math.max(0, -s) * amp * 0.18; }",
    "  }",
    "",
    "  spec.parts.forEach((part, idx) => {",
    "    const pivot = new THREE.Group();",
    "    pivot.name = part.id;",
    "    pivot.position.set(part.position[0], part.position[1], part.position[2]);",
    "    pivot.rotation.set(part.rotation[0], part.rotation[1], part.rotation[2]);",
    "    const geom = makeGeom(part);",
    "    applyCreaseTint(geom, part, idx + 1);",
    "    const mat = new THREE.MeshPhysicalMaterial({",
    "      vertexColors: true,",
    "      roughness: part.glossy ? 0.12 : part.roughness,",
    "      metalness: 0,",
    "      clearcoat: part.glossy ? 0.9 : 0.04,",
    "      clearcoatRoughness: part.glossy ? 0.1 : 0.6,",
    "      sheen: part.fuzzy ? 0.9 : 0,",
    "      sheenRoughness: part.fuzzy ? 0.72 : 1,",
    "      sheenColor: new THREE.Color(part.fuzzy ? '#fff6e8' : '#000000'),",
    "    });",
    "    const mesh = new THREE.Mesh(geom, mat);",
    "    mesh.scale.set(part.scale[0], part.scale[1], part.scale[2]);",
    "    mesh.castShadow = true;",
    "    mesh.receiveShadow = true;",
    "    pivot.add(mesh);",
    "    nodes.set(part.id, { part, pivot, mesh, basePos: pivot.position.clone(), baseRot: pivot.rotation.clone(), baseScale: mesh.scale.clone() });",
    "    animated.push(nodes.get(part.id));",
    "  });",
    "",
    "  for (const entry of nodes.values()) {",
    "    const parentNode = entry.part.parent ? nodes.get(entry.part.parent) : null;",
    "    (parentNode ? parentNode.pivot : root).add(entry.pivot);",
    "  }",
    "",
    "  function update(timeSec) {",
    "    const fps = spec.fps || 12;",
    "    const duration = spec.duration_sec || 4;",
    "    const stepped = Math.floor(timeSec * fps) / fps;",
    "    const w = (Math.PI * 2) / duration;",
    "    for (const item of animated) {",
    "      const { part, pivot, mesh, basePos, baseRot, baseScale } = item;",
    "      pivot.position.copy(basePos);",
    "      pivot.rotation.copy(baseRot);",
    "      mesh.scale.copy(baseScale);",
    "      applyAnimChannel(part.animation, stepped, w, pivot, mesh, baseScale);",
    "      if (part.secondary_animation) applyAnimChannel(part.secondary_animation, stepped, w, pivot, mesh, baseScale);",
    "    }",
    "  }",
    "",
    "  return { root, nodes, update, spec };",
    "}",
    "",
  ].join("\n");
}

function buildInteractiveHtmlViewer(scene, animationPrompt) {
  const safeSceneJson = safeJsonForHtmlScript(scene);
  const safeTitle = String(scene.title || "Claymation Model")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  const safePrompt = String(animationPrompt || scene.description || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle} — Claymation Model</title>
<style>
  :root {
    --bg: ${scene.background};
    --panel: rgba(255, 251, 245, 0.86);
    --line: rgba(68, 52, 38, 0.14);
    --ink: #2a2119;
    --muted: #6e5f51;
    --accent: #c2572e;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; overflow: hidden; background: var(--bg); color: var(--ink); font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
  canvas { display: block; width: 100vw; height: 100vh; }
  .hud {
    position: fixed; top: 10px; left: 10px; max-width: 265px;
    background: rgba(255, 251, 245, 0.92); border: 1px solid var(--line); border-radius: 10px;
    padding: 8px 11px; box-shadow: 0 3px 12px rgba(24, 16, 10, 0.08);
  }
  .hud h1 { margin: 0; font-size: 14px; font-weight: 700; letter-spacing: -0.01em; }
  .hud p { margin: 3px 0 0; font-size: 11px; line-height: 1.35; color: var(--muted); }
  .hud .meta { margin-top: 5px; font-size: 10.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .dock-wrap {
    position: fixed; left: 50%; bottom: 8px; transform: translateX(-50%);
    display: flex; flex-direction: column; align-items: center; gap: 4px;
    max-width: calc(100vw - 16px); z-index: 10;
  }
  .dock-toggle {
    font-size: 10.5px; padding: 2px 9px; border-radius: 999px;
    background: rgba(255, 251, 245, 0.94); border: 1px solid var(--line);
  }
  .dock {
    display: flex; flex-wrap: nowrap; justify-content: center; align-items: center; gap: 4px;
    max-width: 100%; background: rgba(255, 251, 245, 0.94); border: 1px solid var(--line); border-radius: 10px;
    padding: 5px 7px; box-shadow: 0 3px 12px rgba(24, 16, 10, 0.08);
  }
  @media (max-width: 680px) {
    .dock { flex-wrap: wrap; }
  }
  .dock-hidden .dock { display: none; }
  button {
    appearance: none; border: 1px solid var(--line); background: #fffdf9; color: var(--ink);
    border-radius: 6px; padding: 3px 7px; font-size: 10.5px; font-weight: 600; cursor: pointer;
    white-space: nowrap;
  }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fffaf4; }
  button:hover { filter: brightness(0.97); }
  label.ctrl { display: inline-flex; align-items: center; gap: 4px; font-size: 10.5px; color: var(--muted); padding: 0 2px; white-space: nowrap; }
  input[type="range"] { width: 42px; accent-color: var(--accent); }
  select { border: 1px solid var(--line); border-radius: 6px; padding: 2px 4px; background: #fffdf9; color: var(--ink); font-size: 10.5px; }
  .fallback {
    position: fixed; inset: 0; display: none; align-items: center; justify-content: center;
    padding: 24px; text-align: center; background: var(--bg);
  }
</style>
<script type="importmap">
{
  "imports": {
    "three": "https://cdn.jsdelivr.net/npm/three@0.188.0/build/three.module.js",
    "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.188.0/examples/jsm/"
  }
}
</script>
</head>
<body>
<div class="hud">
  <h1 id="scene-title">${safeTitle}</h1>
  <p id="scene-desc">${safePrompt}</p>
  <div class="meta" id="scene-meta">Loading clay set…</div>
</div>

<div class="dock-wrap" id="dock-wrap">
  <button id="btn-toggle-dock" class="dock-toggle" type="button" title="Toggle controls (H)">Hide controls</button>
  <div class="dock" role="toolbar" aria-label="Claymation controls">
    <button id="btn-play" class="primary" type="button">Pause</button>
    <button id="btn-prev" type="button" title="Previous pose">− Frame</button>
    <button id="btn-next" type="button" title="Next pose">+ Frame</button>
    <label class="ctrl">FPS
      <select id="sel-fps">
        <option value="6">6</option>
        <option value="8">8</option>
        <option value="12">12</option>
        <option value="24">24</option>
      </select>
    </label>
    <label class="ctrl">Boil
      <input id="rng-boil" type="range" min="0" max="1" step="0.05" />
    </label>
    <label class="ctrl">Speed
      <input id="rng-speed" type="range" min="0.25" max="2.5" step="0.05" value="1" />
    </label>
    <button id="btn-reset" type="button">Reset view</button>
    <button id="btn-obj" type="button">Export OBJ</button>
    <button id="btn-json" type="button">Export JSON</button>
  </div>
</div>

<div class="fallback" id="fallback-box">
  <div>
    <h2>3D preview requires Three.js 0.188.0</h2>
    <p>You can still export the scene JSON below and render it locally with <code>npx skills add fournarin/claymation</code>.</p>
    <button id="btn-json-fallback" class="primary" type="button">Download scene JSON</button>
  </div>
</div>

<script id="clay-scene" type="application/json">${safeSceneJson}</script>
<script type="module">
const spec = JSON.parse(document.getElementById("clay-scene").textContent);

function downloadBlob(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

document.getElementById("btn-json").addEventListener("click", () => {
  downloadBlob(JSON.stringify(spec, null, 2), "claymation-scene.json", "application/json");
});
document.getElementById("btn-json-fallback").addEventListener("click", () => {
  downloadBlob(JSON.stringify(spec, null, 2), "claymation-scene.json", "application/json");
});

const dockWrap = document.getElementById("dock-wrap");
const btnToggleDock = document.getElementById("btn-toggle-dock");
function toggleDock() {
  const collapsed = dockWrap.classList.toggle("dock-hidden");
  btnToggleDock.textContent = collapsed ? "Show controls" : "Hide controls";
}
btnToggleDock.addEventListener("click", toggleDock);
window.addEventListener("keydown", (e) => {
  if (e.key === "h" || e.key === "H") toggleDock();
});

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

const titleEl = document.getElementById("scene-title");
const descEl = document.getElementById("scene-desc");
const metaEl = document.getElementById("scene-meta");
titleEl.textContent = spec.title || "Claymation Model";
descEl.textContent = spec.description || "";

const isSoftwareGl = (() => {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) return true;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return false;
  }
})();

const renderer = new THREE.WebGLRenderer({
  antialias: !isSoftwareGl,
  powerPreference: "high-performance",
  preserveDrawingBuffer: true,
});
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = !isSoftwareGl;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.domElement.addEventListener("webglcontextlost", (e) => e.preventDefault());
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(spec.background || "#f2ece1");
scene.fog = new THREE.Fog(spec.background || "#f2ece1", 8, 22);

const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
pmrem.dispose();

const camera = new THREE.PerspectiveCamera(
  spec.camera?.fov || 36,
  window.innerWidth / window.innerHeight,
  0.1,
  60
);
camera.position.set(...(spec.camera?.position || [0, 1.85, 4.3]));

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(...(spec.camera?.target || [0, 0.85, 0]));
controls.enableDamping = !isSoftwareGl;
controls.dampingFactor = 0.08;
controls.minDistance = 1.4;
controls.maxDistance = 14;
controls.maxPolarAngle = Math.PI * 0.49;
controls.update();

// Studio miniature lighting
const hemi = new THREE.HemisphereLight("#fff8ed", "#a89279", 0.92);
scene.add(hemi);

const key = new THREE.DirectionalLight(spec.key_light_color || "#fff3de", 2.05);
key.position.set(4.2, 6.2, 3.6);
key.castShadow = !isSoftwareGl;
key.shadow.mapSize.set(1024, 1024);
key.shadow.camera.near = 1;
key.shadow.camera.far = 20;
key.shadow.camera.left = -4;
key.shadow.camera.right = 4;
key.shadow.camera.top = 4;
key.shadow.camera.bottom = -4;
key.shadow.bias = -0.0005;
key.shadow.normalBias = 0.025;
scene.add(key);

const rim = new THREE.DirectionalLight(spec.rim_light_color || "#bfd8f2", 0.88);
rim.position.set(-4.5, 3.4, -3.8);
scene.add(rim);

// Procedural thumbprint + woolly felt bump textures
function makeClayBumpTexture(seed = 7, wool = false) {
  const size = 256;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const g = c.getContext("2d");
  const img = g.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const v = (y / size) * Math.PI * 2;
      let val = 128;
      if (wool) {
        const curlA = Math.sin(u * 8 + Math.cos(v * 6 + seed)) * Math.cos(v * 8 + Math.sin(u * 6 - seed));
        const curlB = Math.sin(u * 17 - v * 13 + seed * 2) * 0.5 + 0.5;
        const fiber = Math.abs(Math.sin(x * 19.3 + y * 31.7 + seed)) * 0.35;
        val = Math.round(Math.min(1, Math.max(0, 0.38 + curlA * 0.28 + curlB * 0.22 + fiber * 0.32)) * 255);
      } else {
        const dx = x / size - 0.52;
        const dy = y / size - 0.48;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const ridge = Math.sin(dist * 92 + Math.sin(u * 2 + seed) * 1.4 + Math.cos(v * 2) * 1.1) * 0.5 + 0.5;
        const smudge = Math.sin(u * 3 + seed) * Math.cos(v * 4 - seed) * 0.25 + 0.5;
        const grain = (Math.sin(x * 12.9898 + y * 78.233 + seed) * 43758.5453) % 1;
        val = Math.round((ridge * 0.45 + smudge * 0.4 + Math.abs(grain) * 0.15) * 255);
      }
      const idx = (y * size + x) * 4;
      img.data[idx] = val;
      img.data[idx + 1] = val;
      img.data[idx + 2] = val;
      img.data[idx + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(wool ? 4 : 2, wool ? 4 : 2);
  return tex;
}

const clayBump = makeClayBumpTexture(11, false);
const woolBump = makeClayBumpTexture(29, true);

const tableMat = new THREE.MeshStandardMaterial({
  color: spec.table_color || "#cbb79c",
  roughness: 0.92,
  metalness: 0,
  bumpMap: clayBump,
  bumpScale: 0.008,
});
const plinth = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 3.35, 0.28, 48), tableMat);
plinth.position.y = -0.14;
plinth.receiveShadow = true;
scene.add(plinth);

const floor = new THREE.Mesh(
  new THREE.CircleGeometry(18, 48),
  new THREE.MeshStandardMaterial({ color: spec.background || "#f2ece1", roughness: 1 })
);
floor.rotation.x = -Math.PI / 2;
floor.position.y = -0.28;
floor.receiveShadow = true;
scene.add(floor);

function buildPartGeometry(part, seedIdx) {
  let geom;
  const seg = part.fuzzy ? 38 : 30;
  const rings = part.fuzzy ? 28 : 22;
  switch (part.shape) {
    case "sphere":
    case "ellipsoid":
      geom = new THREE.SphereGeometry(0.5, seg, rings);
      break;
    case "capsule":
      geom = new THREE.CapsuleGeometry(0.32, 0.56, part.fuzzy ? 16 : 12, seg);
      break;
    case "cylinder":
      geom = new THREE.CylinderGeometry(0.45, 0.48, 1, 26, 6);
      break;
    case "cone":
      geom = new THREE.ConeGeometry(0.48, 1, 26, 6);
      break;
    case "torus":
      geom = new THREE.TorusGeometry(0.4, 0.16, 16, 36);
      break;
    case "roundedBox":
    default:
      geom = new THREE.BoxGeometry(1, 1, 1, 10, 10, 10);
      break;
  }

  // Hand-sculpted clay wobble OR soft wool curls + crease AO
  const pos = geom.attributes.position;
  const nrm = geom.attributes.normal;
  const baseColor = new THREE.Color(part.color || "#d46a3e");
  const colors = new Float32Array(pos.count * 3);
  let minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (part.fuzzy && !part.glossy && nrm) {
      const f = part.fuzziness || 0.85;
      const tuftA = Math.abs(Math.sin(x * 16 + seedIdx * 1.3) * Math.cos(y * 15 - seedIdx * 0.7) * Math.sin(z * 16 + seedIdx));
      const tuftB = Math.abs(Math.sin((x + z) * 23 - y * 19 + seedIdx));
      const disp = (tuftA * 0.044 + tuftB * 0.024) * f;
      pos.setXYZ(i, x + nrm.getX(i) * disp, y + nrm.getY(i) * disp, z + nrm.getZ(i) * disp);
    } else if (!part.glossy) {
      const n = Math.sin(x * 7.1 + seedIdx * 1.9) * Math.cos(y * 6.3 - seedIdx) * Math.sin(z * 6.7 + seedIdx * 0.7);
      const amt = 0.016;
      pos.setXYZ(i, x + n * amt, y + n * amt, z + n * amt);
    }
    const cy = pos.getY(i);
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
  }
  const span = Math.max(0.001, maxY - minY);
  for (let i = 0; i < pos.count; i++) {
    const normY = (pos.getY(i) - minY) / span;
    const ao = part.glossy ? 1 : part.fuzzy ? 0.78 + 0.22 * Math.min(1, Math.max(0, normY)) : 0.72 + 0.28 * Math.min(1, Math.max(0, normY));
    colors[i * 3] = baseColor.r * ao;
    colors[i * 3 + 1] = baseColor.g * ao;
    colors[i * 3 + 2] = baseColor.b * ao;
  }
  geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geom.computeVertexNormals();
  return geom;
}

const root = new THREE.Group();
scene.add(root);
const nodes = new Map();
const items = [];

spec.parts.forEach((part, idx) => {
  const pivot = new THREE.Group();
  pivot.name = part.id;
  pivot.position.set(...(part.position || [0, 0.5, 0]));
  pivot.rotation.set(...(part.rotation || [0, 0, 0]));

  const geom = buildPartGeometry(part, idx + 1);
  const sheenCol = new THREE.Color(part.color || "#fff7eb").lerp(new THREE.Color("#fff9ef"), 0.65);
  const mat = new THREE.MeshPhysicalMaterial({
    vertexColors: true,
    roughness: part.glossy ? 0.1 : part.roughness ?? (part.fuzzy ? 0.94 : 0.86),
    metalness: 0,
    clearcoat: part.glossy ? 0.92 : 0.03,
    clearcoatRoughness: part.glossy ? 0.08 : 0.7,
    sheen: part.fuzzy ? 0.92 : 0,
    sheenRoughness: part.fuzzy ? 0.7 : 1,
    sheenColor: sheenCol,
    bumpMap: part.glossy ? null : part.fuzzy ? woolBump : clayBump,
    bumpScale: part.glossy ? 0 : part.fuzzy ? 0.028 : 0.014,
  });

  const mesh = new THREE.Mesh(geom, mat);
  mesh.scale.set(...(part.scale || [0.5, 0.5, 0.5]));
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  pivot.add(mesh);

  const entry = {
    part,
    idx,
    pivot,
    mesh,
    basePos: pivot.position.clone(),
    baseRot: pivot.rotation.clone(),
    baseScale: mesh.scale.clone(),
  };
  nodes.set(part.id, entry);
  items.push(entry);
});

for (const entry of items) {
  const parentEntry = entry.part.parent ? nodes.get(entry.part.parent) : null;
  (parentEntry ? parentEntry.pivot : root).add(entry.pivot);
}

let playing = true;
let simTime = 0;
let fps = spec.fps || 12;
let boil = spec.boil_intensity ?? 0.45;
let speed = 1;
const duration = spec.duration_sec || 4;
let lastNow = performance.now();

const selFps = document.getElementById("sel-fps");
const rngBoil = document.getElementById("rng-boil");
const rngSpeed = document.getElementById("rng-speed");
const btnPlay = document.getElementById("btn-play");
selFps.value = String([6, 8, 12, 24].includes(fps) ? fps : 12);
rngBoil.value = String(boil);

function hashJitter(seed) {
  const v = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return (v - Math.floor(v)) * 2 - 1;
}

function applyAnimChannel(a, steppedTime, w, pivot, mesh, baseScale) {
  if (!a || !a.type || a.type === "none") return;
  const spd = a.speed || 1;
  const t = steppedTime * w * spd + (a.phase || 0);
  const s = Math.sin(t);
  const amp = a.amplitude || 0;

  if (a.type === "breathe") {
    const d = 1 + s * amp;
    mesh.scale.set(mesh.scale.x * d, mesh.scale.y * (1 + s * amp * 1.15), mesh.scale.z * d);
  } else if (a.type === "bob") {
    pivot.position.y += s * amp;
  } else if (a.type === "hop") {
    const h = Math.abs(s);
    pivot.position.y += h * amp;
    const sq = 0.9 + 0.18 * h;
    mesh.scale.y *= sq;
    mesh.scale.x /= Math.sqrt(sq);
    mesh.scale.z /= Math.sqrt(sq);
  } else if (a.type === "sway" || a.type === "tilt" || a.type === "wave") {
    pivot.rotation[a.axis || "z"] += s * amp;
  } else if (a.type === "spin") {
    pivot.rotation[a.axis || "y"] += t;
  } else if (a.type === "squash") {
    const sq = s * amp;
    mesh.scale.set(mesh.scale.x * (1 - sq * 0.5), mesh.scale.y * (1 + sq), mesh.scale.z * (1 - sq * 0.5));
  } else if (a.type === "pulse") {
    mesh.scale.multiplyScalar(1 + s * amp);
  } else if (a.type === "orbit") {
    pivot.position.x += Math.cos(t) * amp;
    pivot.position.z += Math.sin(t) * amp;
  } else if (a.type === "waddle") {
    const step = Math.abs(Math.sin(t * 2));
    pivot.rotation.z += s * amp;
    pivot.rotation.y += Math.cos(t) * amp * 0.45;
    pivot.position.y += step * amp * 0.55;
    pivot.position.x += s * amp * 0.4;
  } else if (a.type === "jaunt") {
    const hop = Math.abs(Math.sin(t * 2));
    pivot.position.x += Math.sin(t) * amp * 1.1;
    pivot.position.z += Math.sin(t * 2) * amp * 0.55;
    pivot.position.y += hop * amp * 0.45;
    pivot.rotation.y += Math.cos(t) * amp * 0.6;
  } else if (a.type === "dance") {
    const bounce = Math.abs(Math.sin(t * 2));
    pivot.position.y += bounce * amp * 0.5;
    pivot.rotation.y += s * amp * 0.85;
    pivot.rotation.z += Math.cos(t * 2) * amp * 0.35;
  } else if (a.type === "blink") {
    const cyc = ((t / (Math.PI * 2)) % 1 + 1) % 1;
    const close = cyc > 0.88 && cyc < 0.96 ? 0.12 : 1;
    mesh.scale.y = baseScale.y * close;
  } else if (a.type === "wiggle") {
    pivot.rotation[a.axis || "z"] += (Math.sin(t * 2) * 0.68 + Math.sin(t * 3) * 0.32) * amp;
  } else if (a.type === "strut") {
    pivot.rotation.x += s * amp;
    pivot.position.y += Math.max(0, -s) * amp * 0.18;
  }
}

function applyPose(timeSec) {
  const frameIdx = Math.floor(timeSec * fps);
  const steppedTime = frameIdx / fps;
  const w = (Math.PI * 2) / duration;

  for (const item of items) {
    const { part, idx, pivot, mesh, basePos, baseRot, baseScale } = item;

    pivot.position.copy(basePos);
    pivot.rotation.copy(baseRot);
    mesh.scale.copy(baseScale);

    applyAnimChannel(part.animation, steppedTime, w, pivot, mesh, baseScale);
    if (part.secondary_animation) {
      applyAnimChannel(part.secondary_animation, steppedTime, w, pivot, mesh, baseScale);
    }

    // Subtle stop-motion hand-touched surface boil (stepped per frame)
    if (!part.glossy && boil > 0) {
      const j = boil * 0.012;
      pivot.position.x += hashJitter(frameIdx * 13 + idx * 3.1) * j;
      pivot.position.y += hashJitter(frameIdx * 17 + idx * 5.7) * j * 0.65;
      pivot.rotation.z += hashJitter(frameIdx * 19 + idx * 7.3) * boil * 0.016;
    }
  }

  metaEl.textContent =
    items.length + " clay parts · " + fps + " fps (on twos) · frame " + (frameIdx % Math.max(1, Math.round(duration * fps)) + 1) + "/" + Math.max(1, Math.round(duration * fps));
}

const _expV = new THREE.Vector3();
function exportOBJ() {
  root.updateMatrixWorld(true);
  const lines = ["# Exported from ShimShimma Claymation viewer (" + (spec.title || "scene") + ")"];
  let offset = 1;
  for (const item of items) {
    lines.push("o " + item.part.id);
    const pos = item.mesh.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      _expV.fromBufferAttribute(pos, i).applyMatrix4(item.mesh.matrixWorld);
      lines.push("v " + _expV.x.toFixed(4) + " " + _expV.y.toFixed(4) + " " + _expV.z.toFixed(4));
    }
    const index = item.mesh.geometry.index;
    if (index) {
      for (let i = 0; i < index.count; i += 3) {
        lines.push("f " + (index.getX(i) + offset) + " " + (index.getX(i + 1) + offset) + " " + (index.getX(i + 2) + offset));
      }
    } else {
      for (let i = 0; i < pos.count; i += 3) {
        lines.push("f " + (i + offset) + " " + (i + 1 + offset) + " " + (i + 2 + offset));
      }
    }
    offset += pos.count;
  }
  downloadBlob(lines.join("\\n"), "claymation-model.obj", "text/plain");
}

btnPlay.addEventListener("click", () => {
  playing = !playing;
  btnPlay.textContent = playing ? "Pause" : "Play";
  lastNow = performance.now();
});
document.getElementById("btn-prev").addEventListener("click", () => {
  playing = false;
  btnPlay.textContent = "Play";
  simTime = Math.max(0, simTime - 1 / fps);
  applyPose(simTime);
});
document.getElementById("btn-next").addEventListener("click", () => {
  playing = false;
  btnPlay.textContent = "Play";
  simTime += 1 / fps;
  applyPose(simTime);
});
selFps.addEventListener("change", (e) => {
  fps = Number(e.target.value) || 12;
  applyPose(simTime);
});
rngBoil.addEventListener("input", (e) => {
  boil = Number(e.target.value) || 0;
  applyPose(simTime);
});
rngSpeed.addEventListener("input", (e) => {
  speed = Number(e.target.value) || 1;
});
document.getElementById("btn-reset").addEventListener("click", () => {
  camera.position.set(...(spec.camera?.position || [0, 1.85, 4.3]));
  controls.target.set(...(spec.camera?.target || [0, 0.85, 0]));
  controls.update();
});
document.getElementById("btn-obj").addEventListener("click", exportOBJ);

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

let frameId = 0;
function afterDraw(cb) {
  const gl = renderer.getContext();
  if (!gl || typeof gl.fenceSync !== "function") {
    frameId = window.setTimeout(cb, 80);
    return;
  }
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const poll = () => {
    const st = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
    if (st === gl.UNSIGNALED) {
      frameId = window.setTimeout(poll, 5);
    } else {
      if (sync) gl.deleteSync(sync);
      frameId = window.setTimeout(cb, 80);
    }
  };
  frameId = window.setTimeout(poll, 5);
}

applyPose(0);
function tick() {
  const now = performance.now();
  const dt = Math.min(0.15, (now - lastNow) / 1000);
  lastNow = now;
  if (playing) {
    simTime += dt * speed;
    applyPose(simTime);
  }
  controls.update();
  renderer.render(scene, camera);
  if (isSoftwareGl) afterDraw(tick);
  else frameId = requestAnimationFrame(tick);
}
tick();
</script>
</body>
</html>
`;
}

function buildModelOutputs(scene, animationPrompt) {
  const html = buildInteractiveHtmlViewer(scene, animationPrompt);
  const moduleSrc = buildClayModuleSource(scene);
  return [
    {
      name: "claymation-model.html",
      mime_type: "text/html",
      inline_value: html,
    },
    {
      name: "claymation-scene.json",
      mime_type: "application/json",
      inline_value: scene,
    },
    {
      name: "claymation-module.mjs",
      mime_type: "text/javascript",
      inline_value: moduleSrc,
    },
  ];
}

export async function ready(ctx) {
  const hasKey = Boolean(ctx?.secrets?.OPENROUTER_API_KEY);
  ctx?.log?.(
    hasKey
      ? "claymation ready: OPENROUTER_API_KEY configured for vision generation."
      : "claymation ready in spec mode (set OPENROUTER_API_KEY to enable vision generation via OpenRouter).",
  );
  return {
    ready: true,
    summary: hasKey
      ? "Claymation shim ready with OpenRouter vision + fournarin/claymation builder."
      : "Claymation shim ready (skill_guide & build_model active; set OPENROUTER_API_KEY for generate_model).",
    checks: [
      {
        name: "claymation_skill",
        ok: true,
        detail: `${SKILL_INSTALL_CMD} / ${NPM_INSTALL_CMD}`,
      },
      {
        name: "openrouter_api_key",
        ok: hasKey,
        detail: hasKey
          ? "OPENROUTER_API_KEY configured for OpenRouter vision calls."
          : "Missing OPENROUTER_API_KEY — generate_model requires it; build_model and skill_guide work without a key.",
      },
    ],
  };
}

export async function run(input, ctx) {
  const task = String(input?.task ?? "skill_guide").trim();
  const params = input?.params && typeof input.params === "object" ? input.params : {};

  if (task === "skill_guide") {
    const guide = {
      skill: SKILL_REPO,
      skill_install_cmd: SKILL_INSTALL_CMD,
      npm_install_cmd: NPM_INSTALL_CMD,
      openrouter_configured: Boolean(ctx?.secrets?.OPENROUTER_API_KEY),
      recommended_vision_models: RECOMMENDED_VISION_MODELS,
      look_rules: CLAYMATION_LOOK_RULES,
      mcp_workflow: [
        "1. Call upload_file with the user's reference picture to receive an image_artifact_id (art_...).",
        "2. Call submit_task({ shim: 'claymation', task: 'generate_model', inputs: { image_artifact_id, animation_prompt } }).",
        "3. Call get_result(job_id) to download claymation-model.html, claymation-scene.json, and claymation-module.mjs.",
        "4. Or author scene_spec with a coding agent after running `npx skills add fournarin/claymation` and call build_model directly (no API key needed).",
      ],
      scene_schema: {
        required: ["title", "parts"],
        shapes: Array.from(ALLOWED_SHAPES),
        animations: Array.from(ALLOWED_ANIMS),
        axes: Array.from(ALLOWED_AXES),
        max_parts: MAX_PARTS,
      },
    };
    return {
      status: "succeeded",
      summary: `Claymation skill guide (${SKILL_REPO})`,
      outputs: [
        {
          name: "claymation-skill-guide.json",
          mime_type: "application/json",
          inline_value: guide,
        },
      ],
      metrics: { shapes: ALLOWED_SHAPES.size, animations: ALLOWED_ANIMS.size },
    };
  }

  if (task === "build_model") {
    if (!params.scene_spec || typeof params.scene_spec !== "object") {
      return {
        status: "failed",
        summary: "Missing required object 'scene_spec'.",
        outputs: [],
      };
    }
    const scene = normalizeSceneSpec(params.scene_spec, {
      animation_prompt: params.animation_prompt,
    });
    if (scene.parts.length === 0) {
      return {
        status: "failed",
        summary: "scene_spec.parts must include at least one clay primitive.",
        outputs: [],
      };
    }
    const outputs = buildModelOutputs(scene, params.animation_prompt || scene.description);
    return {
      status: "succeeded",
      summary: `Built claymation model "${scene.title}" (${scene.parts.length} parts, ${scene.fps} fps)`,
      outputs,
      metrics: {
        part_count: scene.parts.length,
        fps: scene.fps,
        duration_sec: scene.duration_sec,
        skill: SKILL_REPO,
      },
    };
  }

  if (task === "generate_model") {
    const animationPrompt = String(params.animation_prompt ?? "").trim();
    if (animationPrompt.length < 3) {
      return {
        status: "failed",
        summary: "Missing required 'animation_prompt' (at least 3 characters).",
        outputs: [],
      };
    }

    const apiKey = String(ctx?.secrets?.OPENROUTER_API_KEY ?? "").trim();
    if (!apiKey && ctx?.ai_mode !== "custom_ai") {
      return {
        status: "failed",
        summary:
          "OPENROUTER_API_KEY is not configured. Set OPENROUTER_API_KEY in server secrets, or use claymation.build_model with a scene_spec JSON from npx skills add fournarin/claymation.",
        outputs: [],
      };
    }

    const model = String(params.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;

    let resolvedImageUrl = null;
    if (typeof params.image_data_url === "string" && params.image_data_url.trim()) {
      if (!isValidImageDataUrl(params.image_data_url)) {
        return {
          status: "failed",
          summary: "Invalid image_data_url. Provide a base64 PNG, JPEG, WebP, or GIF data URL.",
          outputs: [],
        };
      }
      resolvedImageUrl = params.image_data_url.trim();
    } else if (typeof params.image_url === "string" && params.image_url.trim()) {
      if (!isSafeHttpsUrl(params.image_url)) {
        return {
          status: "failed",
          summary: "image_url must be a valid public https:// URL.",
          outputs: [],
        };
      }
      resolvedImageUrl = params.image_url.trim();
    }

    const styleNotes = typeof params.style_notes === "string" ? params.style_notes.trim() : "";
    const fps = Math.round(clampNum(params.fps, 4, 24, 12));
    const durationSec = clampNum(params.duration_sec, 1, 16, 4);
    const boilIntensity = clampNum(params.boil_intensity, 0, 1, 0.45);
    const maxTokens = Math.round(clampNum(params.max_tokens, 512, 8192, 4096));

    const userParts = [
      {
        type: "text",
        text: [
          `Animation request: ${animationPrompt}`,
          styleNotes ? `Style notes: ${styleNotes}` : "",
          `Target timing: ${fps} fps (stop-motion on twos), ${durationSec}s loop, boil_intensity ${boilIntensity}.`,
          resolvedImageUrl
            ? "Sculpt the main subject seen in the attached reference picture as a charming procedural stop-motion claymation model."
            : "No reference picture was attached; sculpt a fitting miniature claymation model from the description alone.",
          "Return ONLY the raw JSON scene specification.",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ];

    if (resolvedImageUrl) {
      userParts.push({
        type: "image_url",
        image_url: { url: resolvedImageUrl },
      });
    }

    ctx?.log?.(
      `Calling OpenRouter model '${model}' (${resolvedImageUrl ? "with reference image" : "text-only"}).`,
    );

    let nativeBody = null;
    const text = await ctx.request_ai(
      {
        model,
        required_format: "json",
        messages: [
          { role: "system", content: CLAYMATION_SYSTEM_PROMPT },
          {
            role: "user",
            content: JSON.stringify({ parts: userParts, image_url: resolvedImageUrl }),
          },
        ],
      },
      async () => {
        const resp = await ctx.fetch(OPENROUTER_CHAT_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "X-Title": "ShimShimma Claymation",
          },
          body: JSON.stringify({
            model,
            temperature: 0.4,
            max_tokens: maxTokens,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: CLAYMATION_SYSTEM_PROMPT },
              { role: "user", content: userParts },
            ],
          }),
        });
        if (!resp.ok) {
          const errBody = await resp.text();
          throw new Error(`OpenRouter HTTP ${resp.status}: ${errBody.slice(0, 180)}`);
        }
        nativeBody = await resp.json();
        const content = nativeBody?.choices?.[0]?.message?.content;
        return typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
            : "";
      },
    );
    const parsedScene = extractJsonObject(text);
    if (!parsedScene || typeof parsedScene !== "object") {
      return {
        status: "failed",
        summary: "OpenRouter did not return a valid claymation JSON scene specification.",
        outputs: [],
      };
    }

    const scene = normalizeSceneSpec(parsedScene, {
      animation_prompt: animationPrompt,
      fps,
      duration_sec: durationSec,
      boil_intensity: boilIntensity,
    });
    if (scene.parts.length === 0) {
      return {
        status: "failed",
        summary: "Generated claymation scene contained zero valid parts.",
        outputs: [],
      };
    }

    const modelUsed = typeof nativeBody?.model === "string" && nativeBody.model ? nativeBody.model : model;
    const usage = nativeBody?.usage && typeof nativeBody.usage === "object" ? nativeBody.usage : {};
    const outputs = buildModelOutputs(scene, animationPrompt);

    return {
      status: "succeeded",
      summary: `Generated "${scene.title}" (${scene.parts.length} parts, ${scene.fps} fps) via ${modelUsed}`,
      outputs,
      metrics: {
        model_used: modelUsed,
        part_count: scene.parts.length,
        fps: scene.fps,
        duration_sec: scene.duration_sec,
        prompt_tokens: usage.prompt_tokens ?? 0,
        completion_tokens: usage.completion_tokens ?? 0,
        cost_usd: usage.cost ?? null,
        skill: SKILL_REPO,
      },
    };
  }

  return {
    status: "failed",
    summary: `Unknown claymation task '${task}'. Valid tasks: generate_model, build_model, skill_guide.`,
    outputs: [],
  };
}
$ioc_claymation$
FROM public.shim_versions sv
WHERE sv.shim_version_id = sb.shim_version_id
  AND sv.shim_version_id = 'claymation@1.0.0'
  AND sv.origin = 'builtin' AND COALESCE(sv.is_customized, FALSE) = FALSE
  AND sv.status = 'published';


