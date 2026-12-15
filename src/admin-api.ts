import { Hono, type Context } from "hono";
import { authenticateAdminSession, changeAdminPassword, isUnrestrictedAdminSession, loginAdmin } from "./admin-auth";
import { controlPlaneDb } from "./control-plane-client";
import { DEFAULT_ORGANIZATION_ID } from "./control-plane";
import { apiError, jsonResponse, nowIso, randomToken, sha256Hex } from "./utils";

export function adminJsonResponse(value: unknown, status = 200): Response {
  const response = jsonResponse(value, status);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}

export function adminApiError(status: number, code: string, message: string, fix?: string): Response {
  const response = apiError(status, code, message, fix);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}

function characterLength(value: string): number {
  return [...value].length;
}

async function parseJsonObject(c: Context): Promise<Record<string, unknown> | null> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return null;
  }
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

type ApiKeyRow = {
  api_key_id: string;
  organization_id: string;
  key_hash: string;
  key_preview: string | null;
  name: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

function serializeApiKey(row: ApiKeyRow): Record<string, unknown> {
  return {
    api_key_id: row.api_key_id,
    ...(row.name ? { name: row.name } : {}),
    ...(row.key_preview ? { key_preview: row.key_preview } : {}),
    created_at: row.created_at,
    ...(row.last_used_at ? { last_used_at: row.last_used_at } : {}),
    ...(row.revoked_at ? { revoked_at: row.revoked_at } : {}),
    status: row.revoked_at ? "revoked" : "active",
  };
}

function adminUnauthenticated(): Response {
  return adminApiError(401, "admin_unauthenticated", "A valid admin session is required.", "Sign in through the control panel.");
}

function adminPasswordChangeRequired(): Response {
  return adminApiError(403, "admin_password_change_required", "The initial admin password must be changed before using this endpoint.");
}

export const adminApi = new Hono();

adminApi.post("/login", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return adminApiError(400, "invalid_json", "Request body must be a JSON object.");
  const password = body.password;
  if (typeof password !== "string" || password.length === 0 || characterLength(password) > 4096) {
    return adminApiError(400, "invalid_password", "password must be a non-empty string of at most 4096 characters.");
  }

  const result = await loginAdmin(c.env as Env, password);
  if (result.status === "not_configured") {
    return adminApiError(503, "admin_not_configured", "Admin password authentication is not configured for this deployment.");
  }
  if (result.status === "locked") {
    return adminApiError(429, "admin_login_locked", "Too many failed admin login attempts. Try again later.");
  }
  if (result.status === "invalid") {
    return adminApiError(401, "invalid_admin_password", "The admin password is incorrect.");
  }
  if (result.status === "credential_changed") {
    return adminApiError(503, "admin_credential_changed", "The admin credential changed while the login was being processed.", "Retry the login.");
  }
  return adminJsonResponse({
    session_token: result.sessionToken,
    expires_at: result.expiresAt,
    password_change_required: result.passwordChangeRequired,
    session_scope: result.scope,
  });
});

adminApi.get("/session", async (c) => {
  const session = await authenticateAdminSession(c.req.raw, c.env as Env);
  if (!session) return adminUnauthenticated();
  return adminJsonResponse({
    expires_at: session.expiresAt,
    password_change_required: session.passwordChangeRequired,
    session_scope: session.scope,
  });
});

adminApi.post("/logout", async (c) => {
  const session = await authenticateAdminSession(c.req.raw, c.env as Env);
  if (!session) return adminUnauthenticated();
  await controlPlaneDb(c.env as Env).prepare("UPDATE admin_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL")
    .bind(nowIso(), session.sessionId).run();
  return adminJsonResponse({ success: true });
});

adminApi.post("/password", async (c) => {
  const session = await authenticateAdminSession(c.req.raw, c.env as Env);
  if (!session) return adminUnauthenticated();
  const body = await parseJsonObject(c);
  if (!body) return adminApiError(400, "invalid_json", "Request body must be a JSON object.");
  const currentPassword = body.current_password;
  const nextPassword = body.next_password;
  if (typeof currentPassword !== "string" || currentPassword.length === 0 || characterLength(currentPassword) > 4096) {
    return adminApiError(400, "invalid_password", "current_password must be a non-empty string of at most 4096 characters.");
  }
  if (typeof nextPassword !== "string") {
    return adminApiError(400, "invalid_password", "next_password must be a string.");
  }
  if (characterLength(nextPassword) < 12) {
    return adminApiError(400, "password_too_short", "next_password must contain at least 12 characters.");
  }
  if (characterLength(nextPassword) > 1024) {
    return adminApiError(400, "password_too_long", "next_password must contain at most 1024 characters.");
  }

  const result = await changeAdminPassword(c.env as Env, currentPassword, nextPassword);
  if (result.status === "not_configured") {
    return adminApiError(503, "admin_not_configured", "Admin password authentication is not configured for this deployment.");
  }
  if (result.status === "locked") {
    return adminApiError(429, "admin_login_locked", "Too many failed admin login attempts. Try again later.");
  }
  if (result.status === "invalid_current") {
    return adminApiError(401, "invalid_current_password", "The current admin password is incorrect.");
  }
  if (result.status === "credential_changed") {
    return adminApiError(503, "admin_credential_changed", "The admin credential changed while the password change was being processed.", "Sign in again and retry the password change.");
  }
  return adminJsonResponse({
    success: true,
    session_token: result.sessionToken,
    expires_at: result.expiresAt,
    password_change_required: false,
    session_scope: "admin",
  });
});

adminApi.get("/api-keys", async (c) => {
  const session = await authenticateAdminSession(c.req.raw, c.env as Env);
  if (!session) return adminUnauthenticated();
  if (!isUnrestrictedAdminSession(session)) return adminPasswordChangeRequired();
  const result = await controlPlaneDb(c.env as Env).prepare(
    "SELECT * FROM api_keys WHERE organization_id = ? ORDER BY created_at DESC, api_key_id DESC",
  ).bind(session.organizationId).all<ApiKeyRow>();
  const keys = (result.results ?? []).map(serializeApiKey);
  return adminJsonResponse({ count: keys.length, api_keys: keys });
});

adminApi.post("/api-keys", async (c) => {
  const session = await authenticateAdminSession(c.req.raw, c.env as Env);
  if (!session) return adminUnauthenticated();
  if (!isUnrestrictedAdminSession(session)) return adminPasswordChangeRequired();
  const body = await parseJsonObject(c);
  if (!body) return adminApiError(400, "invalid_json", "Request body must be a JSON object.");
  let name: string | null = null;
  if (body.name !== undefined) {
    if (typeof body.name !== "string") {
      return adminApiError(400, "invalid_name", "name must be a string of at most 120 characters.");
    }
    const trimmed = body.name.trim();
    if (characterLength(trimmed) > 120) {
      return adminApiError(400, "invalid_name", "name must be a string of at most 120 characters.");
    }
    name = trimmed || null;
  }

  const env = c.env as Env;
  const token = `omk_${randomToken(32)}`;
  const keyHash = await sha256Hex(token);
  const row: ApiKeyRow = {
    api_key_id: `key_${randomToken(16)}`,
    organization_id: DEFAULT_ORGANIZATION_ID,
    key_hash: keyHash,
    key_preview: `${token.slice(0, 10)}...${token.slice(-4)}`,
    name,
    created_at: nowIso(),
    last_used_at: null,
    revoked_at: null,
  };
  await controlPlaneDb(env).prepare(
    `INSERT INTO api_keys (api_key_id, organization_id, key_hash, key_preview, name, created_at, last_used_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).bind(row.api_key_id, row.organization_id, row.key_hash, row.key_preview, row.name, row.created_at).run();
  return adminJsonResponse({ ...serializeApiKey(row), token }, 201);
});

adminApi.post("/api-keys/:api_key_id/revoke", async (c) => {
  const session = await authenticateAdminSession(c.req.raw, c.env as Env);
  if (!session) return adminUnauthenticated();
  if (!isUnrestrictedAdminSession(session)) return adminPasswordChangeRequired();
  const env = c.env as Env;
  const row = await controlPlaneDb(env).prepare("SELECT * FROM api_keys WHERE organization_id = ? AND api_key_id = ?")
    .bind(session.organizationId, c.req.param("api_key_id")).first<ApiKeyRow>();
  if (!row) return adminApiError(404, "api_key_not_found", "The API key does not exist.");
  if (!row.revoked_at) {
    row.revoked_at = nowIso();
    await controlPlaneDb(env).prepare("UPDATE api_keys SET revoked_at = ? WHERE api_key_id = ?")
      .bind(row.revoked_at, row.api_key_id).run();
  }
  return adminJsonResponse(serializeApiKey(row));
});
