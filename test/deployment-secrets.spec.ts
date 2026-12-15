import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { authenticate } from "../src/control-plane";

describe("deployment secrets", () => {
  it("generates idempotent per-deployment secrets in the control plane", async () => {
    const stub = env.CONTROL_PLANE.get(env.CONTROL_PLANE.idFromName("default"));
    const first = await stub.getOrCreateDeploymentSecret("root_api_key");
    const second = await stub.getOrCreateDeploymentSecret("root_api_key");
    expect(first).toBe(second);
    expect(first.length).toBeGreaterThanOrEqual(32);
    const signing = await stub.getOrCreateDeploymentSecret("internal_signing_secret");
    expect(signing).not.toBe(first);
  });

  it("authenticates v0 requests with the auto-generated root key when no override is set", async () => {
    const stub = env.CONTROL_PLANE.get(env.CONTROL_PLANE.idFromName("default"));
    const key = await stub.getOrCreateDeploymentSecret("root_api_key");
    const { ROOT_API_KEY: _dropped, ...modifiedEnv } = env;
    const authed = await authenticate(
      new Request("http://localhost", { headers: { authorization: `Bearer ${key}` } }),
      modifiedEnv as Env,
    );
    expect(authed).toEqual({ organizationId: "org_default" });
    const wrong = await authenticate(
      new Request("http://localhost", { headers: { authorization: "Bearer wrong-token" } }),
      modifiedEnv as Env,
    );
    expect(wrong).toBeNull();
  });

  it("prefers the ROOT_API_KEY override when set", async () => {
    const authed = await authenticate(
      new Request("http://localhost", { headers: { authorization: "Bearer test-root-key" } }),
      env,
    );
    expect(authed).toEqual({ organizationId: "org_default" });
  });
});
