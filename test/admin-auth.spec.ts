import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const TEST_ADMIN_INITIAL_PASSWORD = "test-admin-password-long-enough";
const AUTH_REPLACEMENT_PASSWORD = "auth-spec-replacement-password-long-enough";

async function postAdminJson(path: string, body: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return SELF.fetch(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function responseBody(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

describe("admin authentication", () => {
  it("bootstraps, forces a password change, proxies as admin, and logs out", async () => {
    const wrongLogin = await postAdminJson("/admin/api/login", { password: "not-the-initial-password" });
    expect(wrongLogin.status).toBe(401);
    expect((await responseBody(wrongLogin)).code).toBe("invalid_admin_password");

    const login = await postAdminJson("/admin/api/login", { password: TEST_ADMIN_INITIAL_PASSWORD });
    expect(login.status).toBe(200);
    const loginBody = await responseBody(login);
    expect(loginBody.password_change_required).toBe(true);
    expect(loginBody.session_scope).toBe("password_change");
    const restrictedToken = String(loginBody.session_token);
    expect(restrictedToken).toMatch(/^oms_/);

    const restrictedProxy = await SELF.fetch("http://localhost/admin/api/v0/inboxes", {
      headers: { authorization: `Bearer ${restrictedToken}` },
    });
    expect(restrictedProxy.status).toBe(403);
    expect((await responseBody(restrictedProxy)).code).toBe("admin_password_change_required");

    const change = await postAdminJson("/admin/api/password", {
      current_password: TEST_ADMIN_INITIAL_PASSWORD,
      next_password: AUTH_REPLACEMENT_PASSWORD,
    }, restrictedToken);
    expect(change.status).toBe(200);
    const changeBody = await responseBody(change);
    expect(changeBody.success).toBe(true);
    expect(changeBody.password_change_required).toBe(false);
    expect(changeBody.session_scope).toBe("admin");
    const adminToken = String(changeBody.session_token);
    expect(adminToken).toMatch(/^oms_/);
    expect(adminToken).not.toBe(restrictedToken);

    const oldSession = await SELF.fetch("http://localhost/admin/api/session", {
      headers: { authorization: `Bearer ${restrictedToken}` },
    });
    expect(oldSession.status).toBe(401);
    expect((await responseBody(oldSession)).code).toBe("admin_unauthenticated");

    const proxy = await SELF.fetch("http://localhost/admin/api/v0/inboxes", {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(proxy.status).toBe(200);
    const proxyBody = await responseBody(proxy);
    expect(Array.isArray(proxyBody.inboxes)).toBe(true);

    const logout = await SELF.fetch("http://localhost/admin/api/logout", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(logout.status).toBe(200);
    expect((await responseBody(logout)).success).toBe(true);

    const loggedOutSession = await SELF.fetch("http://localhost/admin/api/session", {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(loggedOutSession.status).toBe(401);
    expect((await responseBody(loggedOutSession)).code).toBe("admin_unauthenticated");

    const initialPasswordAgain = await postAdminJson("/admin/api/login", { password: TEST_ADMIN_INITIAL_PASSWORD });
    expect(initialPasswordAgain.status).toBe(401);
    expect((await responseBody(initialPasswordAgain)).code).toBe("invalid_admin_password");
  });
});
