import { pool } from "@/aws/db";

export interface IocRunRow {
  run_id: string;
  tenant_id: string;
  client_id: string;
  job_id: string;
  shim_name: string;
  shim_version_id: string;
  task_name: string;
  namespace: string;
  ai_mode: "api" | "custom_ai";
  status: "WAITING_AI" | "RUNNING" | "DONE" | "FAILED";
  step_token: string | null;
  resume_lease_until: string | Date | null;
  input_json: Record<string, unknown>;
  answers_json: string[];
  ticket_json: Record<string, unknown> | null;
  response_json: Record<string, unknown> | null;
  processed_tokens: string[];
}

export async function getIocRun(runId: string, tenantId: string): Promise<IocRunRow | null> {
  const { rows } = await pool.query<IocRunRow>(
    `SELECT run_id, tenant_id, client_id, job_id, shim_name, shim_version_id,
            task_name, namespace, ai_mode, status, step_token, resume_lease_until, input_json,
            answers_json, ticket_json, response_json, processed_tokens
     FROM public.ioc_runs WHERE run_id = $1 AND tenant_id = $2 LIMIT 1`,
    [runId, tenantId],
  );
  return rows[0] ?? null;
}

export async function createIocRun(args: {
  runId: string;
  tenantId: string;
  clientId: string;
  jobId: string;
  shimName: string;
  shimVersionId: string;
  taskName: string;
  namespace: string;
  aiMode: "api" | "custom_ai";
  input: Record<string, unknown>;
  stepToken?: string | null;
  status: IocRunRow["status"];
  ticket?: Record<string, unknown> | null;
  response?: Record<string, unknown> | null;
}): Promise<void> {
  await pool.query(
    `INSERT INTO public.ioc_runs
       (run_id, tenant_id, client_id, job_id, shim_name, shim_version_id,
         task_name, namespace, ai_mode, status, step_token, resume_lease_until, input_json,
        ticket_json, response_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb)`,
    [
      args.runId,
      args.tenantId,
      args.clientId,
      args.jobId,
      args.shimName,
      args.shimVersionId,
      args.taskName,
      args.namespace,
      args.aiMode,
      args.status,
      args.stepToken ?? null,
      JSON.stringify(args.input),
      JSON.stringify(args.ticket ?? null),
      JSON.stringify(args.response ?? null),
    ],
  );
  await appendIocDelta(args.runId, args.stepToken ?? null, "run_started", {
    shim: args.shimName,
    task: args.taskName,
    ai_mode: args.aiMode,
  });
}

export async function updateIocRun(args: {
  runId: string;
  tenantId: string;
  status: IocRunRow["status"];
  stepToken?: string | null;
  answers?: string[];
  ticket?: Record<string, unknown> | null;
  response?: Record<string, unknown> | null;
  processedTokens?: string[];
}): Promise<void> {
  await pool.query(
    `UPDATE public.ioc_runs
     SET status = $3, step_token = $4, resume_lease_until = NULL,
         answers_json = COALESCE($5::jsonb, answers_json),
         ticket_json = $6::jsonb,
         response_json = $7::jsonb,
         processed_tokens = COALESCE($8::jsonb, processed_tokens),
         updated_at = now()
     WHERE run_id = $1 AND tenant_id = $2`,
    [
      args.runId,
      args.tenantId,
      args.status,
      args.stepToken ?? null,
      args.answers === undefined ? null : JSON.stringify(args.answers),
      JSON.stringify(args.ticket ?? null),
      JSON.stringify(args.response ?? null),
      args.processedTokens === undefined ? null : JSON.stringify(args.processedTokens),
    ],
  );
}

export async function appendIocDelta(
  runId: string,
  stepToken: string | null,
  eventType: "run_started" | "ticket_issued" | "ai_submit" | "complete" | "failed",
  payload: Record<string, unknown>,
): Promise<void> {
  await pool.query(
    `INSERT INTO public.ioc_deltas (run_id, seq, step_token, event_type, payload)
     SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3, $4::jsonb
     FROM public.ioc_deltas WHERE run_id = $1`,
    [runId, stepToken, eventType, JSON.stringify(payload)],
  );
}

export async function submitIocAnswer(args: {
  runId: string;
  tenantId: string;
  clientId: string;
  stepToken: string;
  output: string;
}): Promise<{ run: IocRunRow; answers: string[]; processedTokens: string[]; replay: boolean }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<IocRunRow>(
      `SELECT run_id, tenant_id, client_id, job_id, shim_name, shim_version_id,
              task_name, namespace, ai_mode, status, step_token, resume_lease_until, input_json,
              answers_json, ticket_json, response_json, processed_tokens
       FROM public.ioc_runs WHERE run_id = $1 AND tenant_id = $2 FOR UPDATE`,
      [args.runId, args.tenantId],
    );
    const run = rows[0];
    if (!run) throw new Error("IOC_RUN_NOT_FOUND");
    if (run.client_id !== args.clientId) throw new Error("IOC_RUN_FORBIDDEN");
    if (run.processed_tokens.includes(args.stepToken)) {
      await client.query("COMMIT");
      return {
        run,
        answers: run.answers_json,
        processedTokens: run.processed_tokens,
        replay: run.status !== "RUNNING",
      };
    }
    if (run.status !== "WAITING_AI" || run.step_token !== args.stepToken) {
      throw new Error("IOC_STEP_TOKEN_STALE");
    }
    const answers = [...run.answers_json, args.output];
    const processedTokens = [...run.processed_tokens, args.stepToken].slice(-30);
    await client.query(
      `UPDATE public.ioc_runs SET answers_json = $3::jsonb, processed_tokens = $4::jsonb,
         status = 'RUNNING', step_token = NULL, ticket_json = NULL,
         resume_lease_until = now() + interval '55 seconds', updated_at = now()
       WHERE run_id = $1 AND tenant_id = $2`,
      [args.runId, args.tenantId, JSON.stringify(answers), JSON.stringify(processedTokens)],
    );
    await client.query(
      `INSERT INTO public.ioc_deltas (run_id, seq, step_token, event_type, payload)
       SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, 'ai_submit', $3::jsonb
       FROM public.ioc_deltas WHERE run_id = $1`,
      [args.runId, args.stepToken, JSON.stringify({ output_chars: args.output.length })],
    );
    await client.query("COMMIT");
    return { run: { ...run, status: "RUNNING", step_token: null }, answers, processedTokens, replay: false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function claimInterruptedIocRun(args: {
  runId: string;
  tenantId: string;
  clientId: string;
  stepToken: string;
}): Promise<{ claimed: boolean; run: IocRunRow | null }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<IocRunRow>(
      `SELECT run_id, tenant_id, client_id, job_id, shim_name, shim_version_id,
              task_name, namespace, ai_mode, status, step_token, resume_lease_until,
              input_json, answers_json, ticket_json, response_json, processed_tokens
       FROM public.ioc_runs WHERE run_id = $1 AND tenant_id = $2 FOR UPDATE`,
      [args.runId, args.tenantId],
    );
    const run = rows[0] ?? null;
    if (!run || run.client_id !== args.clientId || run.status !== "RUNNING" || !run.processed_tokens.includes(args.stepToken)) {
      await client.query("COMMIT");
      return { claimed: false, run };
    }
    const lease = run.resume_lease_until ? new Date(run.resume_lease_until).getTime() : 0;
    if (lease > Date.now()) {
      await client.query("COMMIT");
      return { claimed: false, run };
    }
    await client.query(
      `UPDATE public.ioc_runs SET resume_lease_until = now() + interval '55 seconds', updated_at = now()
       WHERE run_id = $1 AND tenant_id = $2`,
      [args.runId, args.tenantId],
    );
    await client.query("COMMIT");
    return { claimed: true, run };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
