import { controlPlaneDb } from "./control-plane-client";
import { nowIso, parseJsonObject, randomToken, sha256Hex, timingSafeStringEqual } from "./utils";

export const DEFAULT_ORGANIZATION_ID = "org_default";
export const DEFAULT_POD_ID = "00000000-0000-4000-8000-000000000000";

export type InboxRow = {
  inbox_id: string;
  organization_id: string;
  email: string;
  display_name: string | null;
  client_id: string | null;
  status: string | null;
  deactivate_at: string | null;
  signature_json: string | null;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
};

export async function ensureDefaultOrganization(env: Env): Promise<void> {
  await controlPlaneDb(env).prepare(
    "INSERT OR IGNORE INTO organizations (id, name, created_at) VALUES (?, ?, ?)",
  ).bind(DEFAULT_ORGANIZATION_ID, "Default Organization", nowIso()).run();
}

export async function resolveRootApiKey(env: Env): Promise<string> {
  return env.ROOT_API_KEY ?? controlPlaneDb(env).getOrCreateDeploymentSecret("root_api_key");
}

export async function resolveSigningSecret(env: Env): Promise<string> {
  return env.INTERNAL_SIGNING_SECRET ?? controlPlaneDb(env).getOrCreateDeploymentSecret("internal_signing_secret");
}

export async function authenticate(request: Request, env: Env): Promise<{ organizationId: string } | null> {
  const header = request.headers.get("authorization");
  if (!header?.toLowerCase().startsWith("bearer ")) return null;
  const token = header.slice(7).trim();
  if (!token) return null;

  await ensureDefaultOrganization(env);

  const rootKey = await resolveRootApiKey(env);
  if (await timingSafeStringEqual(token, rootKey)) {
    return { organizationId: DEFAULT_ORGANIZATION_ID };
  }

  const keyHash = await sha256Hex(token);
  const row = await controlPlaneDb(env).prepare(
    `SELECT organization_id FROM api_keys
     WHERE key_hash = ? AND revoked_at IS NULL`,
  ).bind(keyHash).first<{ organization_id: string }>();

  if (!row) return null;
  await controlPlaneDb(env).prepare("UPDATE api_keys SET last_used_at = ? WHERE key_hash = ?").bind(nowIso(), keyHash).run();
  return { organizationId: row.organization_id };
}

export function serializeInbox(row: InboxRow): Record<string, unknown> {
  return {
    pod_id: DEFAULT_POD_ID,
    inbox_id: row.inbox_id,
    email: row.email,
    ...(row.display_name ? { display_name: row.display_name } : {}),
    ...(row.client_id ? { client_id: row.client_id } : {}),
    ...(row.status ? { status: row.status } : {}),
    ...(row.deactivate_at ? { deactivate_at: row.deactivate_at } : {}),
    ...(row.signature_json ? { signature: parseJsonObject(row.signature_json) } : {}),
    ...(row.metadata_json ? { metadata: parseJsonObject(row.metadata_json) } : {}),
    updated_at: row.updated_at,
    created_at: row.created_at,
  };
}

export async function findInboxByClientId(env: Env, organizationId: string, clientId: string): Promise<InboxRow | null> {
  return controlPlaneDb(env).prepare(
    "SELECT * FROM inboxes WHERE organization_id = ? AND client_id = ?",
  ).bind(organizationId, clientId).first<InboxRow>();
}

export async function findInbox(env: Env, inboxId: string): Promise<InboxRow | null> {
  return controlPlaneDb(env).prepare(
    "SELECT * FROM inboxes WHERE inbox_id = ?",
  ).bind(inboxId.toLowerCase()).first<InboxRow>();
}

export function generateUsername(): string {
  return `agent-${randomToken(10)}`;
}
