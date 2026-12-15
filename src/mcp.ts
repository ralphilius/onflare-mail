import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { authenticate } from "./control-plane";
import { apiError } from "./utils";

export type McpApiCaller = (path: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; body: unknown }>;

function structuredToolResult(status: number, payload: unknown) {
  const structuredContent = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : { result: payload };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent,
    ...(status >= 400 ? { isError: true } : {}),
  };
}

async function callApiTool(callApi: McpApiCaller, path: string, init?: { method?: string; body?: unknown }) {
  const response = await callApi(path, init);
  return structuredToolResult(response.status, response.body);
}

function inboxPath(inboxId: string): string {
  return `/v0/inboxes/${encodeURIComponent(inboxId)}`;
}

function createServer(callApi: McpApiCaller): McpServer {
  const server = new McpServer({ name: "onflare-mail", version: "0.1.0" });

  server.registerTool("list_inboxes", {
    description: "List Onflare Mail inboxes.",
    inputSchema: z.object({}),
  }, async () => callApiTool(callApi, "/v0/inboxes"));

  server.registerTool("create_inbox", {
    description: "Create an Onflare Mail inbox.",
    inputSchema: z.object({
      username: z.string().min(1).optional(),
      display_name: z.string().optional(),
      client_id: z.string().optional(),
    }),
  }, async (input) => callApiTool(callApi, "/v0/inboxes", { method: "POST", body: input }));

  server.registerTool("list_messages", {
    description: "List messages in an inbox.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional(),
    }),
  }, async ({ inbox_id, limit }) => callApiTool(callApi, `${inboxPath(inbox_id)}/messages${limit ? `?limit=${limit}` : ""}`));

  server.registerTool("get_message", {
    description: "Get a message from an inbox.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      message_id: z.string().min(1),
    }),
  }, async ({ inbox_id, message_id }) => callApiTool(callApi, `${inboxPath(inbox_id)}/messages/${encodeURIComponent(message_id)}`));

  server.registerTool("search_messages", {
    description:
      "Search messages in an inbox. The free-text query matches subject and body content; combine with structured filters for sender, recipient, subject, date range, direction, and attachments.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      q: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      subject: z.string().optional(),
      date_start: z.string().optional(),
      date_end: z.string().optional(),
      direction: z.enum(["inbound", "outbound"]).optional(),
      has_attachment: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
  }, async ({ inbox_id, limit, has_attachment, ...filters }) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined) params.set(key, String(value));
    }
    if (has_attachment !== undefined) params.set("has_attachment", String(has_attachment));
    if (limit) params.set("limit", String(limit));
    const suffix = params.size ? `?${params.toString()}` : "";
    return callApiTool(callApi, `${inboxPath(inbox_id)}/messages/search${suffix}`);
  });

  server.registerTool("send_message", {
    description: "Send an email message from an inbox.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      to: z.array(z.string()).min(1),
      subject: z.string().optional(),
      text: z.string().optional(),
      html: z.string().optional(),
      cc: z.array(z.string()).optional(),
      bcc: z.array(z.string()).optional(),
    }),
  }, async ({ inbox_id, ...body }) => callApiTool(callApi, `${inboxPath(inbox_id)}/messages/send`, { method: "POST", body }));

  server.registerTool("reply_message", {
    description: "Reply to an email message.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      message_id: z.string().min(1),
      text: z.string().optional(),
      html: z.string().optional(),
      reply_all: z.boolean().optional(),
    }),
  }, async ({ inbox_id, message_id, ...body }) => callApiTool(callApi, `${inboxPath(inbox_id)}/messages/${encodeURIComponent(message_id)}/reply`, { method: "POST", body }));

  server.registerTool("list_threads", {
    description: "List threads in an inbox.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional(),
    }),
  }, async ({ inbox_id, limit }) => callApiTool(callApi, `${inboxPath(inbox_id)}/threads${limit ? `?limit=${limit}` : ""}`));

  server.registerTool("get_thread", {
    description: "Get a thread from an inbox.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      thread_id: z.string().min(1),
    }),
  }, async ({ inbox_id, thread_id }) => callApiTool(callApi, `${inboxPath(inbox_id)}/threads/${encodeURIComponent(thread_id)}`));

  server.registerTool("list_drafts", {
    description: "List drafts in an inbox, most recently updated first. Items include recipients, subject, and preview but not full bodies.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional(),
    }),
  }, async ({ inbox_id, limit }) => callApiTool(callApi, `${inboxPath(inbox_id)}/drafts${limit ? `?limit=${limit}` : ""}`));

  server.registerTool("create_draft", {
    description:
      "Create a draft email in an inbox without sending it. Supply in_reply_to to draft a reply whose recipients, subject, and threading derive from the referenced message. A human or the operator can review and send it later.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      to: z.array(z.string()).optional(),
      cc: z.array(z.string()).optional(),
      bcc: z.array(z.string()).optional(),
      subject: z.string().optional(),
      text: z.string().optional(),
      html: z.string().optional(),
      in_reply_to: z.string().optional(),
      reply_all: z.boolean().optional(),
      client_id: z.string().optional(),
      labels: z.array(z.string()).optional(),
    }),
  }, async ({ inbox_id, ...body }) => callApiTool(callApi, `${inboxPath(inbox_id)}/drafts`, { method: "POST", body }));

  server.registerTool("get_draft", {
    description: "Get a draft with its full body content.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      draft_id: z.string().min(1),
    }),
  }, async ({ inbox_id, draft_id }) => callApiTool(callApi, `${inboxPath(inbox_id)}/drafts/${encodeURIComponent(draft_id)}`));

  server.registerTool("update_draft", {
    description:
      "Edit fields on an existing draft. Omitted fields stay unchanged; passing null (or an empty array for recipient fields) clears a field.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      draft_id: z.string().min(1),
      to: z.array(z.string()).nullable().optional(),
      cc: z.array(z.string()).nullable().optional(),
      bcc: z.array(z.string()).nullable().optional(),
      subject: z.string().nullable().optional(),
      text: z.string().nullable().optional(),
      html: z.string().nullable().optional(),
      labels: z.array(z.string()).nullable().optional(),
    }),
  }, async ({ inbox_id, draft_id, ...body }) => {
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      if (value !== undefined) patch[key] = value;
    }
    return callApiTool(callApi, `${inboxPath(inbox_id)}/drafts/${encodeURIComponent(draft_id)}`, { method: "PATCH", body: patch });
  });

  server.registerTool("delete_draft", {
    description: "Discard a draft without sending it.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      draft_id: z.string().min(1),
    }),
  }, async ({ inbox_id, draft_id }) => callApiTool(callApi, `${inboxPath(inbox_id)}/drafts/${encodeURIComponent(draft_id)}`, { method: "DELETE" }));

  server.registerTool("send_draft", {
    description: "Send a draft, delivering it as an outbound email. The draft is consumed on success.",
    inputSchema: z.object({
      inbox_id: z.string().min(1),
      draft_id: z.string().min(1),
    }),
  }, async ({ inbox_id, draft_id }) => callApiTool(callApi, `${inboxPath(inbox_id)}/drafts/${encodeURIComponent(draft_id)}/send`, { method: "POST", body: {} }));

  server.registerTool("list_events", {
    description: "List Onflare Mail events.",
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).optional(),
    }),
  }, async ({ limit }) => callApiTool(callApi, `/v0/events${limit ? `?limit=${limit}` : ""}`));

  return server;
}

export async function handleMcpRequest(request: Request, env: Env, callApi: McpApiCaller): Promise<Response> {
  const auth = await authenticate(request, env);
  if (!auth) return apiError(401, "unauthenticated", "A valid bearer API key is required.", "Set Authorization: Bearer <api key>.");
  const handler = createMcpHandler(() => createServer(callApi), {
    legacy: "stateless",
    onerror: (error) => console.error("mcp_request_failed", error),
  });
  return handler.fetch(request);
}
