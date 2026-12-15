import { SELF } from "cloudflare:test";
import { expect } from "vitest";

const TEST_ADMIN_INITIAL_PASSWORD = "test-admin-password-long-enough";
const BOOTSTRAP_REPLACEMENT_PASSWORD = "replacement-admin-password-long-enough";

type AdminLoginResponse = {
  session_token: string;
  password_change_required: boolean;
  session_scope: string;
};

type AdminPasswordResponse = {
  session_token: string;
  password_change_required: boolean;
  session_scope: string;
};

async function postAdminJson(path: string, body: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return SELF.fetch(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

export async function bootstrapAdminSession(): Promise<string> {
  const login = await postAdminJson("/admin/api/login", { password: TEST_ADMIN_INITIAL_PASSWORD });
  expect(login.status).toBe(200);
  const loginBody = await login.json() as AdminLoginResponse;
  expect(loginBody.session_token).toMatch(/^oms_/);
  expect(loginBody.password_change_required).toBe(true);
  expect(loginBody.session_scope).toBe("password_change");

  const change = await postAdminJson("/admin/api/password", {
    current_password: TEST_ADMIN_INITIAL_PASSWORD,
    next_password: BOOTSTRAP_REPLACEMENT_PASSWORD,
  }, loginBody.session_token);
  expect(change.status).toBe(200);
  const changeBody = await change.json() as AdminPasswordResponse;
  expect(changeBody.session_token).toMatch(/^oms_/);
  expect(changeBody.password_change_required).toBe(false);
  expect(changeBody.session_scope).toBe("admin");
  return changeBody.session_token;
}
