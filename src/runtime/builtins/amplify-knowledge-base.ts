// lib/shims/builtins/amplify-knowledge-base.ts
import crypto from "node:crypto";
import { ulid } from "ulid";
import { backupKbDocumentToS3, isS3BackupConfigured } from "@/aws/s3";
import { pool } from "@/aws/db";
import { ShimNotFoundError, ShimValidationError, type BuiltInShimDefinition } from "@/runtime/types";

const SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,95}$/;

function sanitizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 96)
    .replace(/^[-_]+|[-_]+$/g, "");
}

export const amplifyKnowledgeBaseShim: BuiltInShimDefinition = {
  name: "amplify-knowledge-base",
  tasks: ["write_kb", "query_kb", "get_kb", "list_kb", "delete_kb"],
  timeoutMs: 60_000,

  validate(taskName, inputs) {
    if (taskName === "write_kb") {
      const title = typeof inputs.title === "string" ? inputs.title.trim() : "";
      const content = typeof inputs.content === "string" ? inputs.content : "";
      if (!title || !content.trim()) {
        throw new ShimValidationError("write_kb requires non-empty 'title' and 'content'", {
          fieldPath: !title ? "title" : "content",
        });
      }
      if (content.length > 100_000) {
        throw new ShimValidationError(
          `KB content length ${content.length} exceeds max 100000 characters`,
          { fieldPath: "content" },
        );
      }
      const slug = sanitizeSlug(
        typeof inputs.slug === "string" && inputs.slug.trim() ? inputs.slug : title,
      );
      if (!slug || !SLUG_REGEX.test(slug)) {
        throw new ShimValidationError(`Invalid KB slug derived from '${slug}'`, {
          fieldPath: "slug",
        });
      }
    } else if (taskName === "query_kb") {
      const query = typeof inputs.query === "string" ? inputs.query.trim() : "";
      if (!query) {
        throw new ShimValidationError("query_kb requires non-empty 'query'", {
          fieldPath: "query",
        });
      }
    } else if (taskName === "get_kb" || taskName === "delete_kb") {
      const slug = sanitizeSlug(typeof inputs.slug === "string" ? inputs.slug : "");
      if (!slug || !SLUG_REGEX.test(slug)) {
        throw new ShimValidationError(`${taskName} requires a valid 'slug'`, {
          fieldPath: "slug",
        });
      }
    }
  },

  async probeReadiness() {
    let dbOk = false;
    let dbDetail = "Unavailable";
    try {
      await pool.query("SELECT 1");
      dbOk = true;
      dbDetail = "Managed Postgres reachable.";
    } catch (err) {
      dbDetail = err instanceof Error ? err.message : String(err);
    }
    return {
      state: dbOk ? "ready" : "failed",
      summary: dbOk
        ? "Knowledge Base bridge is ready."
        : `Knowledge Base DB check failed: ${dbDetail}`,
      checks: [
        { name: "postgres_kb", ok: dbOk, detail: dbDetail },
        {
          name: "s3_backup",
          ok: true,
          detail: isS3BackupConfigured()
            ? "S3 KB backup enabled."
            : "S3 backup not connected (Postgres storage still active).",
        },
      ],
    };
  },

  async execute(ctx) {
    const inputMap = ctx.inputs;

    if (ctx.taskName === "write_kb") {
      const title = String(inputMap.title).trim();
      const content = String(inputMap.content);
      const slug = sanitizeSlug(
        typeof inputMap.slug === "string" && inputMap.slug.trim() ? inputMap.slug : title,
      );
      const tags = Array.isArray(inputMap.tags)
        ? Array.from(
            new Set(
              inputMap.tags
                .filter((t): t is string => typeof t === "string")
                .map((t) => t.trim().toLowerCase())
                .filter(Boolean),
            ),
          ).slice(0, 20)
        : [];
      const metadata =
        inputMap.metadata &&
        typeof inputMap.metadata === "object" &&
        !Array.isArray(inputMap.metadata)
          ? (inputMap.metadata as Record<string, unknown>)
          : {};
      const contentBytes = Buffer.from(content, "utf-8");
      const sha256 = crypto.createHash("sha256").update(contentBytes).digest("hex");
      const docId = `kb_${ulid()}`;

      const frontmatter = [
        "---",
        `title: ${JSON.stringify(title)}`,
        `slug: ${JSON.stringify(slug)}`,
        `namespace: ${JSON.stringify(ctx.namespace)}`,
        `tags: ${JSON.stringify(tags)}`,
        `sha256: ${sha256}`,
        "---",
        "",
        content.trimEnd(),
        "",
      ].join("\n");

      const s3BackupKey = await backupKbDocumentToS3({
        namespace: ctx.namespace,
        slug,
        content: frontmatter,
        meta: {
          doc_id: docId,
          tenant_id: ctx.tenantId,
          namespace: ctx.namespace,
          slug,
          title,
          tags,
          metadata,
          sha256,
          byte_size: contentBytes.length,
          job_id: ctx.jobId,
        },
      });

      const { rows: upRows } = await pool.query<{
        doc_id: string;
        version: number;
        created_at: string;
        updated_at: string;
      }>(
        `INSERT INTO public.kb_documents
           (doc_id, tenant_id, namespace, slug, title, content, tags, metadata_json, sha256, byte_size, s3_backup_key, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb, $9, $10, $11, 1)
         ON CONFLICT (tenant_id, namespace, slug) DO UPDATE SET
           title = EXCLUDED.title,
           content = EXCLUDED.content,
           tags = EXCLUDED.tags,
           metadata_json = EXCLUDED.metadata_json,
           sha256 = EXCLUDED.sha256,
           byte_size = EXCLUDED.byte_size,
           s3_backup_key = EXCLUDED.s3_backup_key,
           version = public.kb_documents.version + 1,
           updated_at = now()
         RETURNING doc_id, version, created_at, updated_at`,
        [
          docId,
          ctx.tenantId,
          ctx.namespace,
          slug,
          title,
          content,
          tags,
          JSON.stringify(metadata),
          sha256,
          contentBytes.length,
          s3BackupKey,
        ],
      );
      const saved = upRows[0];
      if (!saved) {
        throw new Error(`Failed to persist KB document '${slug}'.`);
      }
      const docSummary = {
        doc_id: saved.doc_id,
        namespace: ctx.namespace,
        slug,
        title,
        tags,
        metadata,
        sha256,
        byte_size: contentBytes.length,
        s3_backup_key: s3BackupKey,
        version: saved.version,
        created_at: saved.created_at,
        updated_at: saved.updated_at,
      };
      return {
        state: "succeeded",
        summary: `Saved KB doc '${slug}' (v${saved.version}, ${contentBytes.length} bytes)`,
        result: { ...docSummary },
        backupExtras: { inputs: ctx.rawInputs },
      };
    }

    if (ctx.taskName === "query_kb") {
      const query = String(inputMap.query).trim();
      const topK =
        typeof inputMap.top_k === "number" && Number.isFinite(inputMap.top_k)
          ? Math.min(Math.max(Math.round(inputMap.top_k), 1), 25)
          : 5;
      const allNamespaces = inputMap.all_namespaces === true;
      const tags = Array.isArray(inputMap.tags)
        ? inputMap.tags
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean)
        : [];

      const sqlParams: unknown[] = [ctx.tenantId, query];
      let whereClause = "tenant_id = $1";
      if (!allNamespaces) {
        sqlParams.push(ctx.namespace);
        whereClause += ` AND namespace = $${sqlParams.length}`;
      }
      if (tags.length > 0) {
        sqlParams.push(tags);
        whereClause += ` AND tags && $${sqlParams.length}::text[]`;
      }
      sqlParams.push(`%${query}%`);
      const ilikeIdx = sqlParams.length;
      sqlParams.push(topK);
      const limitIdx = sqlParams.length;

      const { rows: ftsRows } = await pool.query<{
        doc_id: string;
        namespace: string;
        slug: string;
        title: string;
        content: string;
        tags: string[];
        s3_backup_key: string | null;
        version: number;
        score: number;
        updated_at: string;
      }>(
        `SELECT doc_id, namespace, slug, title, content, tags, s3_backup_key, version, updated_at,
                ts_rank_cd(to_tsvector('english', title || ' ' || content), websearch_to_tsquery('english', $2))::float8 AS score
         FROM public.kb_documents
         WHERE ${whereClause}
           AND (
             to_tsvector('english', title || ' ' || content) @@ websearch_to_tsquery('english', $2)
             OR title ILIKE $${ilikeIdx}
             OR content ILIKE $${ilikeIdx}
           )
         ORDER BY score DESC, updated_at DESC
         LIMIT $${limitIdx}`,
        sqlParams,
      );

      const merged = ftsRows.slice(0, topK).map((r) => ({
        text: r.content.slice(0, 1200),
        score: r.score > 0 ? Number(r.score.toFixed(4)) : 0.1,
        source_uri: r.s3_backup_key
          ? `s3://kb/${r.namespace}/${r.slug}.md`
          : `pg://kb_documents/${r.namespace}/${r.slug}`,
        slug: r.slug,
        title: r.title,
        namespace: r.namespace,
        tags: r.tags,
        version: r.version,
      }));
      return {
        state: "succeeded",
        summary: `Retrieved ${merged.length} KB chunk(s) for '${query.slice(0, 60)}'`,
        result: { query, count: merged.length, chunks: merged },
        backupExtras: { inputs: ctx.rawInputs },
      };
    }

    if (ctx.taskName === "get_kb") {
      const slug = sanitizeSlug(String(inputMap.slug));
      const { rows } = await pool.query<{
        doc_id: string;
        namespace: string;
        slug: string;
        title: string;
        content: string;
        tags: string[];
        metadata_json: Record<string, unknown>;
        sha256: string;
        byte_size: number;
        s3_backup_key: string | null;
        version: number;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT doc_id, namespace, slug, title, content, tags, metadata_json, sha256, byte_size, s3_backup_key, version, created_at, updated_at
         FROM public.kb_documents
         WHERE tenant_id = $1 AND namespace = $2 AND slug = $3`,
        [ctx.tenantId, ctx.namespace, slug],
      );
      const doc = rows[0];
      if (!doc) {
        throw new ShimNotFoundError(`Note not found: ${slug}`, {
          hint: "Call amplify-knowledge-base.list_kb to see available slugs in this namespace.",
        });
      }
      return {
        state: "succeeded",
        summary: `Fetched KB doc '${doc.slug}' (v${doc.version})`,
        result: {
          doc_id: doc.doc_id,
          slug: doc.slug,
          version: doc.version,
          sha256: doc.sha256,
        },
        responseExtras: { document: doc },
        backupExtras: { inputs: ctx.rawInputs },
      };
    }

    if (ctx.taskName === "list_kb") {
      const tagFilter =
        typeof inputMap.tag === "string" && inputMap.tag.trim()
          ? inputMap.tag.trim().toLowerCase()
          : null;
      const limit =
        typeof inputMap.limit === "number" && Number.isFinite(inputMap.limit)
          ? Math.min(Math.max(Math.round(inputMap.limit), 1), 100)
          : 50;
      const listParams: unknown[] = [ctx.tenantId, ctx.namespace];
      let tagClause = "";
      if (tagFilter) {
        listParams.push(tagFilter);
        tagClause = ` AND $${listParams.length} = ANY(tags)`;
      }
      listParams.push(limit);
      const { rows } = await pool.query<{
        doc_id: string;
        namespace: string;
        slug: string;
        title: string;
        tags: string[];
        sha256: string;
        byte_size: number;
        s3_backup_key: string | null;
        version: number;
        updated_at: string;
      }>(
        `SELECT doc_id, namespace, slug, title, tags, sha256, byte_size, s3_backup_key, version, updated_at
         FROM public.kb_documents
         WHERE tenant_id = $1 AND namespace = $2${tagClause}
         ORDER BY updated_at DESC
         LIMIT $${listParams.length}`,
        listParams,
      );
      return {
        state: "succeeded",
        summary: `Listed ${rows.length} KB document(s)`,
        result: { count: rows.length },
        responseExtras: { documents: rows },
        backupExtras: { inputs: ctx.rawInputs },
      };
    }

    // delete_kb
    const slug = sanitizeSlug(String(inputMap.slug));
    const delRes = await pool.query<{ slug: string; s3_backup_key: string | null }>(
      `DELETE FROM public.kb_documents
       WHERE tenant_id = $1 AND namespace = $2 AND slug = $3
       RETURNING slug, s3_backup_key`,
      [ctx.tenantId, ctx.namespace, slug],
    );
    const deleted = delRes.rows.length > 0;
    const preservedS3Key = delRes.rows[0]?.s3_backup_key ?? null;
    return {
      state: "succeeded",
      summary: deleted
        ? `Deleted KB doc '${slug}' (S3 archive kept)`
        : `KB doc '${slug}' not found`,
      result: {
        slug,
        deleted,
        s3_archive_key: preservedS3Key,
      },
      backupExtras: { inputs: ctx.rawInputs },
    };
  },
};
