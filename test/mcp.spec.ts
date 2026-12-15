import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const auth = { authorization: "Bearer test-root-key" };

function mcpBody(method: string, id?: number, params?: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, ...(params ? { params } : {}) });
}

async function postMcp(body: string, headers: Record<string, string> = auth): Promise<Response> {
  return SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body,
  });
}


async function readMcpJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!text.startsWith("event:")) return JSON.parse(text) as Record<string, unknown>;
  const data = text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
  return JSON.parse(data) as Record<string, unknown>;
}


async function callTool(id: number, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await postMcp(mcpBody("tools/call", id, { name, arguments: args }));
  expect(response.status).toBe(200);
  return readMcpJson(response);
}

describe("MCP endpoint", () => {
  it("requires authentication and exposes inbox tools", async () => {
    const initialize = mcpBody("initialize", 1, {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0.0" },
    });

    const unauthenticated = await postMcp(initialize, {});
    expect(unauthenticated.status).toBe(401);

    const initialized = await postMcp(initialize);
    expect(initialized.status).toBe(200);
    const initializeResult = await readMcpJson(initialized) as { result?: { serverInfo?: { name?: string } } };
    expect(initializeResult.result?.serverInfo?.name).toBe("onflare-mail");

    const ready = await postMcp(mcpBody("notifications/initialized"));
    expect([200, 202]).toContain(ready.status);

    const toolsResponse = await postMcp(mcpBody("tools/list", 2));
    expect(toolsResponse.status).toBe(200);
    const toolsResult = await readMcpJson(toolsResponse) as { result?: { tools?: Array<{ name: string }> } };
    expect(toolsResult.result?.tools?.map((tool) => tool.name)).toContain("list_inboxes");

    const createResult = await callTool(3, "create_inbox", { username: "mcp-agent", display_name: "MCP Agent" }) as { result?: { structuredContent?: { inbox_id?: string } } };
    expect(createResult.result?.structuredContent?.inbox_id).toBe("mcp-agent@mail.example.com");

    const sendResult = await callTool(4, "send_message", {
      inbox_id: "mcp-agent@mail.example.com",
      to: ["person@example.org"],
      subject: "MCP smoke",
      text: "Sent through MCP.",
    }) as { result?: { structuredContent?: { message_id?: string } } };
    expect(sendResult.result?.structuredContent?.message_id).toMatch(/^<.+@mail.example.com>$/);

    const callResult = await callTool(5, "list_inboxes", {}) as { result?: { structuredContent?: { inboxes?: Array<{ inbox_id?: string }> } } };
    expect(callResult.result?.structuredContent?.inboxes?.some((inbox) => inbox.inbox_id === "mcp-agent@mail.example.com")).toBe(true);

    const draftResult = await callTool(6, "create_draft", {
      inbox_id: "mcp-agent@mail.example.com",
      to: ["person@example.org"],
      subject: "MCP draft",
      text: "Drafted through MCP.",
    }) as { result?: { structuredContent?: { draft_id?: string } } };
    const draftId = draftResult.result?.structuredContent?.draft_id;
    expect(draftId).toMatch(/^draft_[a-z0-9]{16}$/);

    const searchResult = await callTool(7, "search_messages", {
      inbox_id: "mcp-agent@mail.example.com",
      q: "MCP smoke",
    }) as { result?: { structuredContent?: { count?: number } } };
    expect(searchResult.result?.structuredContent?.count).toBe(1);

    const updateResult = await callTool(8, "update_draft", {
      inbox_id: "mcp-agent@mail.example.com",
      draft_id: draftId,
      subject: "MCP draft revised",
    }) as { result?: { structuredContent?: { subject?: string } } };
    expect(updateResult.result?.structuredContent?.subject).toBe("MCP draft revised");

    const sendDraftResult = await callTool(9, "send_draft", {
      inbox_id: "mcp-agent@mail.example.com",
      draft_id: draftId,
    }) as { result?: { structuredContent?: { message_id?: string } } };
    expect(sendDraftResult.result?.structuredContent?.message_id).toMatch(/^<.+@mail.example.com>$/);

    const listResult = await callTool(10, "list_drafts", { inbox_id: "mcp-agent@mail.example.com" }) as { result?: { structuredContent?: { count?: number } } };
    expect(listResult.result?.structuredContent?.count).toBe(0);
  });
});
