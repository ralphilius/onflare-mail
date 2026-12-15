import { DEFAULT_ORGANIZATION_ID, ensureDefaultOrganization } from "./control-plane";
import { controlPlaneDb } from "./control-plane-client";
import type { AdminLoginResult, AdminPasswordChangeResult } from "./control-plane-do";
import { nowIso, sha256Hex } from "./utils";

export type AdminSession = {
  sessionId: string;
  organizationId: string;
  expiresAt: string;
  scope: "admin" | "password_change";
  passwordChangeRequired: boolean;
};

export async function loginAdmin(env: Env, password: string): Promise<AdminLoginResult> {
  await ensureDefaultOrganization(env);
  const bootstrapPassword = typeof env.ADMIN_INITIAL_PASSWORD === "string" && env.ADMIN_INITIAL_PASSWORD.length > 0
    ? env.ADMIN_INITIAL_PASSWORD
    : null;
  const bootstrapFingerprint = bootstrapPassword === null
    ? null
    : await sha256Hex(`onflare-admin-bootstrap:${bootstrapPassword}`);
  const bootstrapVersionTimestamp = bootstrapPassword === null
    ? null
    : env.CF_VERSION_METADATA?.timestamp ?? null;
  return controlPlaneDb(env).loginAdmin({
    organizationId: DEFAULT_ORGANIZATION_ID,
    password,
    bootstrapPassword,
    bootstrapFingerprint,
    bootstrapVersionTimestamp,
    now: nowIso(),
  });
}

export async function changeAdminPassword(env: Env, currentPassword: string, nextPassword: string): Promise<AdminPasswordChangeResult> {
  return controlPlaneDb(env).changeAdminPassword({
    organizationId: DEFAULT_ORGANIZATION_ID,
    currentPassword,
    nextPassword,
    now: nowIso(),
  });
}

export async function authenticateAdminSession(request: Request, env: Env): Promise<AdminSession | null> {
  const header = request.headers.get("authorization");
  if (!header?.toLowerCase().startsWith("bearer ")) return null;
  const token = header.slice(7).trim();
  if (!/^oms_[a-z0-9]{32}$/.test(token)) return null;

  const tokenHash = await sha256Hex(token);
  const now = nowIso();
  const row = await controlPlaneDb(env).prepare(
    `SELECT admin_sessions.session_id, admin_sessions.organization_id, admin_sessions.expires_at,
      admin_sessions.scope, admin_credentials.password_change_required
     FROM admin_sessions
     JOIN admin_credentials ON admin_credentials.organization_id = admin_sessions.organization_id
     WHERE admin_sessions.token_hash = ?
       AND admin_sessions.revoked_at IS NULL
       AND admin_sessions.expires_at > ?`,
  ).bind(tokenHash, now).first<{
    session_id: string;
    organization_id: string;
    expires_at: string;
    scope: "admin" | "password_change";
    password_change_required: number;
  }>();
  if (!row) return null;

  await controlPlaneDb(env).prepare("UPDATE admin_sessions SET last_used_at = ? WHERE session_id = ?").bind(now, row.session_id).run();
  return {
    sessionId: row.session_id,
    organizationId: row.organization_id,
    expiresAt: row.expires_at,
    scope: row.scope,
    passwordChangeRequired: row.password_change_required !== 0,
  };
}

export function isUnrestrictedAdminSession(session: AdminSession): boolean {
  return session.scope === "admin" && !session.passwordChangeRequired;
}
