import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { bootstrapAdminSession } from "./admin-test-utils";

async function readMcpJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!text.startsWith("event:")) return JSON.parse(text) as Record<string, unknown>;
  const data = text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
  return JSON.parse(data) as Record<string, unknown>;
}

describe("admin-generated API keys", () => {
  it("creates a full-access key, hides its hash and plaintext, and revokes it idempotently", async () => {
    const adminToken = await bootstrapAdminSession();
    const adminAuth = { authorization: `Bearer ${adminToken}` };

    const create = await SELF.fetch("http://localhost/admin/api/api-keys", {
      method: "POST",
      headers: { ...adminAuth, "content-type": "application/json" },
      body: JSON.stringify({ name: "lifecycle key" }),
    });
    expect(create.status).toBe(201);
    const created = await create.json() as Record<string, unknown> & { api_key_id: string; token: string };
    expect(created.api_key_id).toMatch(/^key_/);
    expect(created.name).toBe("lifecycle key");
    expect(created.status).toBe("active");
    expect(created.token).toMatch(/^omk_/);
    expect(created).not.toHaveProperty("key_hash");
    const plaintextToken = created.token;

    const rest = await SELF.fetch("http://localhost/v0/inboxes", {
      headers: { authorization: `Bearer ${plaintextToken}` },
    });
    expect(rest.status).toBe(200);

    const initializeBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      },
    });
    const mcp = await SELF.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${plaintextToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: initializeBody,
    });
    expect(mcp.status).toBe(200);
    const mcpBody = await readMcpJson(mcp) as { result?: { serverInfo?: { name?: string } } };
    expect(mcpBody.result?.serverInfo?.name).toBe("onflare-mail");

    const list = await SELF.fetch("http://localhost/admin/api/api-keys", { headers: adminAuth });
    expect(list.status).toBe(200);
    const listText = await list.text();
    expect(listText).not.toContain(plaintextToken);
    const listed = JSON.parse(listText) as { count: number; api_keys: Array<Record<string, unknown>> };
    const listedKey = listed.api_keys.find((key) => key.api_key_id === created.api_key_id);
    expect(listedKey).toBeDefined();
    expect(listedKey?.key_preview).toBe(`${plaintextToken.slice(0, 10)}...${plaintextToken.slice(-4)}`);
    expect(listedKey?.status).toBe("active");
    expect(listedKey).not.toHaveProperty("key_hash");

    const revokePath = `http://localhost/admin/api/api-keys/${encodeURIComponent(created.api_key_id)}/revoke`;
    const revoke = await SELF.fetch(revokePath, { method: "POST", headers: adminAuth });
    expect(revoke.status).toBe(200);
    const revoked = await revoke.json() as Record<string, unknown>;
    expect(revoked.status).toBe("revoked");
    expect(revoked.revoked_at).toEqual(expect.any(String));

    const listAfterRevoke = await SELF.fetch("http://localhost/admin/api/api-keys", { headers: adminAuth });
    expect(listAfterRevoke.status).toBe(200);
    const revokedList = await listAfterRevoke.json() as { api_keys: Array<Record<string, unknown>> };
    expect(revokedList.api_keys.find((key) => key.api_key_id === created.api_key_id)?.status).toBe("revoked");

    const restAfterRevoke = await SELF.fetch("http://localhost/v0/inboxes", {
      headers: { authorization: `Bearer ${plaintextToken}` },
    });
    expect(restAfterRevoke.status).toBe(401);

    const revokeAgain = await SELF.fetch(revokePath, { method: "POST", headers: adminAuth });
    expect(revokeAgain.status).toBe(200);
    const revokeAgainBody = await revokeAgain.json() as Record<string, unknown>;
    expect(revokeAgainBody.status).toBe("revoked");
  });
});
