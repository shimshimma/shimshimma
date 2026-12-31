"use server";

import { revalidatePath } from "next/cache";
import {
  friendlyClientRoleLabel,
  resolveClientRolePolicy,
  type ClientRole,
} from "@/core/client-roles";
import { pool } from "@/aws/db";
import { logInfo } from "@/core/logger";
import { authorizeAction, type ActionResult } from "./shared";

export async function updateClientRoleAction(input: {
  clientId: string;
  role: ClientRole;
}): Promise<ActionResult> {
  return authorizeAction("Failed to update chat role.", async () => {
    const clientId = input.clientId.trim();
    if (!clientId) {
      return { ok: false, message: "Client ID is required." };
    }
    const rolePolicy = resolveClientRolePolicy({ role: input.role });
    const patch = {
      role: rolePolicy.role,
      accepts_delegations: rolePolicy.accepts_delegations,
      can_request: rolePolicy.can_request,
    };
    const { rows } = await pool.query<{
      client_id: string;
      verified_capabilities: string[] | null;
      probe_results_json: Record<string, unknown> | null;
    }>(
      `UPDATE public.client_profiles
       SET probe_results_json = COALESCE(probe_results_json, '{}'::jsonb) || $3::jsonb
       WHERE tenant_id = $1 AND client_id = $2
       RETURNING client_id, verified_capabilities, probe_results_json`,
      ["default", clientId, JSON.stringify(patch)],
    );
    const row = rows[0];
    if (!row) {
      return { ok: false, message: `Chat '${clientId}' is not registered yet.` };
    }
    const probe = row.probe_results_json ?? {};
    const resolved = resolveClientRolePolicy({
      role: probe.role,
      accepts_delegations: probe.accepts_delegations,
      can_request: probe.can_request,
      accepted_action_types: probe.accepted_action_types,
      capabilities: row.verified_capabilities ?? [],
    });
    revalidatePath("/");
    logInfo("admin.client.updated", { component: "admin.clients", client_id: clientId, field: "role", value: resolved.role });
    return {
      ok: true,
      message: `${clientId} is now set to ${friendlyClientRoleLabel(resolved.role)}.`,
    };
  });
}
