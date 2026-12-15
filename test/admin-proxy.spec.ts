import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { bootstrapAdminSession } from "./admin-test-utils";

const rootAuth = { authorization: "Bearer test-root-key" };
let adminToken: string;

async function createInbox(username: string): Promise<string> {
  const response = await SELF.fetch("http://localhost/v0/inboxes", {
    method: "POST",
    headers: { ...rootAuth, "content-type": "application/json" },
    body: JSON.stringify({ username }),
  });
  expect(response.status).toBe(200);
  const inbox = await response.json() as { inbox_id: string };
  return inbox.inbox_id;
}

async function proxyFetch(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${adminToken}` };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return SELF.fetch(`http://localhost/admin/api/v0${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

describe("admin API proxy", () => {
  beforeAll(async () => {
    adminToken = await bootstrapAdminSession();
  });

  it("preserves encoded path parameters through the proxy", async () => {
    const inboxId = await createInbox("proxy-encoded");
    const encodedMessageId = encodeURIComponent("<slash/id@mail.example.com>");
    const missing = await proxyFetch(`/inboxes/${encodeURIComponent(inboxId)}/messages/${encodedMessageId}`);
    expect(missing.status).toBe(404);
    const body = await missing.json() as Record<string, unknown>;
    expect(body.code).toBe("message_not_found");
    expect(missing.status).not.toBe(501);
  });

  it("forwards mutation bodies and query strings", async () => {
    const createWebhook = await proxyFetch("/webhooks", {
      method: "POST",
      body: { url: "https://example.com/hook", event_types: ["message.received"] },
    });
    expect(createWebhook.status).toBe(201);
    const webhook = await createWebhook.json() as { webhook_id: string };

    const patch = await proxyFetch(`/webhooks/${encodeURIComponent(webhook.webhook_id)}`, {
      method: "PATCH",
      body: { enabled: false },
    });
    expect(patch.status).toBe(200);
    const patchBody = await patch.json() as Record<string, unknown>;
    expect(patchBody.enabled).toBe(false);

    const inboxes = await proxyFetch("/inboxes?limit=1");
    expect(inboxes.status).toBe(200);
    const inboxBody = await inboxes.json() as { limit: number; inboxes: unknown[] };
    expect(inboxBody.limit).toBe(1);
    expect(Array.isArray(inboxBody.inboxes)).toBe(true);

    const remove = await proxyFetch(`/webhooks/${encodeURIComponent(webhook.webhook_id)}`, { method: "DELETE" });
    expect(remove.status).toBe(200);
    const removeBody = await remove.json() as Record<string, unknown>;
    expect(removeBody.success).toBe(true);
  });

  it("returns JSON security headers for unknown admin API paths without shadowing the proxy", async () => {
    const missing = await SELF.fetch("http://localhost/admin/api/sessions");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(missing.headers.get("x-content-type-options")).toBe("nosniff");
    const missingBody = await missing.json() as Record<string, unknown>;
    expect(missingBody.code).toBe("admin_not_found");

    const unsupported = await proxyFetch("/definitely-unknown");
    expect(unsupported.status).toBe(501);
    const unsupportedBody = await unsupported.json() as Record<string, unknown>;
    expect(unsupportedBody.code).toBe("unsupported_agentmail_operation");
    expect(unsupported.headers.get("cache-control")).toBe("no-store");
    expect(unsupported.headers.get("x-content-type-options")).toBe("nosniff");
  });
});
