import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { bootstrapAdminSession } from "./admin-test-utils";

const ORIGINAL_ADMIN_PASSWORD = "test-admin-password-long-enough";
const ROTATED_ADMIN_PASSWORD = "rotated-admin-recovery-password-long-enough";

function envWithBootstrapPassword(password: string, timestamp: string): Env {
  return {
    ...env,
    ADMIN_INITIAL_PASSWORD: password,
    CF_VERSION_METADATA: { ...env.CF_VERSION_METADATA, timestamp },
  };
}

function originalVersionTimestampMillis(): number {
  const parsed = Date.parse(env.CF_VERSION_METADATA.timestamp);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

async function login(password: string, environment: Env): Promise<Response> {
  return worker.fetch(new Request("http://localhost/admin/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  }), environment, createExecutionContext());
}

async function getSession(token: string, environment: Env): Promise<Response> {
  return worker.fetch(new Request("http://localhost/admin/api/session", {
    headers: { authorization: `Bearer ${token}` },
  }), environment, createExecutionContext());
}

describe("admin password recovery through secret rotation", () => {
  it("rotates only on proof of the new secret and never rolls back to an older version", async () => {
    const preRotationAdminToken = await bootstrapAdminSession();

    const originalMillis = originalVersionTimestampMillis();
    const newerTimestamp = new Date(originalMillis + 60_000).toISOString();
    const olderTimestamp = new Date(originalMillis).toISOString();
    const rotatedEnv = envWithBootstrapPassword(ROTATED_ADMIN_PASSWORD, newerTimestamp);
    const olderOriginalEnv = envWithBootstrapPassword(ORIGINAL_ADMIN_PASSWORD, olderTimestamp);

    const wrongAttempt = await login("definitely-not-the-rotated-password", rotatedEnv);
    expect(wrongAttempt.status).toBe(401);
    const wrongAttemptBody = await wrongAttempt.json() as Record<string, unknown>;
    expect(wrongAttemptBody.code).toBe("invalid_admin_password");

    const stillValid = await getSession(preRotationAdminToken, rotatedEnv);
    expect(stillValid.status).toBe(200);

    const rotatedLogin = await login(ROTATED_ADMIN_PASSWORD, rotatedEnv);
    expect(rotatedLogin.status).toBe(200);
    const rotatedBody = await rotatedLogin.json() as Record<string, unknown>;
    expect(rotatedBody.session_token).toMatch(/^oms_/);
    expect(rotatedBody.password_change_required).toBe(true);
    expect(rotatedBody.session_scope).toBe("password_change");

    const revokedPreRotationSession = await getSession(preRotationAdminToken, rotatedEnv);
    expect(revokedPreRotationSession.status).toBe(401);
    const revokedSessionBody = await revokedPreRotationSession.json() as Record<string, unknown>;
    expect(revokedSessionBody.code).toBe("admin_unauthenticated");

    const oldVersionLogin = await login(ORIGINAL_ADMIN_PASSWORD, olderOriginalEnv);
    expect(oldVersionLogin.status).toBe(401);
    const oldVersionBody = await oldVersionLogin.json() as Record<string, unknown>;
    expect(oldVersionBody.code).toBe("invalid_admin_password");

    const rotatedLoginAgain = await login(ROTATED_ADMIN_PASSWORD, rotatedEnv);
    expect(rotatedLoginAgain.status).toBe(200);
    const rotatedAgainBody = await rotatedLoginAgain.json() as Record<string, unknown>;
    expect(rotatedAgainBody.password_change_required).toBe(true);

    const missingBootstrapEnv = { ...env, ADMIN_INITIAL_PASSWORD: undefined } as unknown as Env;
    const missingBootstrapLogin = await login(ROTATED_ADMIN_PASSWORD, missingBootstrapEnv);
    expect(missingBootstrapLogin.status).toBe(503);
    const missingBootstrapBody = await missingBootstrapLogin.json() as Record<string, unknown>;
    expect(missingBootstrapBody.code).toBe("admin_not_configured");
  });
});
