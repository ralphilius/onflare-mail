import { Hono } from "hono";
import { adminApi, adminApiError } from "./admin-api";
import { authenticateAdminSession, isUnrestrictedAdminSession } from "./admin-auth";
import { authenticate, DEFAULT_ORGANIZATION_ID, findInbox, findInboxByClientId, generateUsername, resolveRootApiKey, resolveSigningSecret, serializeInbox, type InboxRow } from "./control-plane";
import { controlPlaneDb } from "./control-plane-client";
import { ControlPlane } from "./control-plane-do";
import { Mailbox, type OutboundAttachmentInput } from "./mailbox";
import { handleMcpRequest } from "./mcp";
import { downloadContentDisposition } from "./download-utils";
import { asArray, buildRawMessage, normalizeProviderMessageId, parseOutboundAttachments } from "./outbound";
import { apiError, isValidEmail, jsonResponse, normalizeEmail, nowIso, sha256HexBytes, hmacSha256Hex, hmacSha256Base64, randomToken, timingSafeStringEqual } from "./utils";
import { isPlausibleAddrSpec, parseFirstTopLevelAddress } from "./mail-utils";

type Variables = {
  organizationId: string;
};

export { ControlPlane, Mailbox };

const app = new Hono<{ Variables: Variables }>();

function mailbox(env: Env, inboxId: string): DurableObjectStub<Mailbox> {
  return env.MAILBOX.get(env.MAILBOX.idFromName(inboxId.toLowerCase())) as DurableObjectStub<Mailbox>;
}

type PreparedSend = {
  inbox: NonNullable<Awaited<ReturnType<typeof findInbox>>>;
  input: Record<string, unknown>;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string[];
  labels: string[];
  headers: Record<string, string>;
  attachments: OutboundAttachmentInput[];
};

function senderAddress(inbox: NonNullable<Awaited<ReturnType<typeof findInbox>>>): string {
  return inbox.display_name ? `${inbox.display_name} <${inbox.email}>` : inbox.email;
}

function withSignature(inbox: NonNullable<Awaited<ReturnType<typeof findInbox>>>, text: string | undefined, html: string | undefined): { text?: string; html?: string } {
  let signature: { text?: string; html?: string } | undefined;
  try {
    signature = inbox.signature_json ? JSON.parse(inbox.signature_json) as { text?: string; html?: string } : undefined;
  } catch {
    signature = undefined;
  }
  if (!signature?.text) return { ...(text !== undefined ? { text } : {}), ...(html !== undefined ? { html } : {}) };
  const nextText = text !== undefined && !text.includes(signature.text) ? `${text}\n\n${signature.text}` : text;
  const htmlSignature = signature.html ?? signature.text.replace(/\n/g, "<br>");
  const nextHtml = html !== undefined && !html.includes(htmlSignature) ? `${html}${htmlSignature}` : html;
  return { ...(nextText !== undefined ? { text: nextText } : {}), ...(nextHtml !== undefined ? { html: nextHtml } : {}) };
}

async function parseSendRequest(c: { req: { json(): Promise<unknown> } }, inbox: NonNullable<Awaited<ReturnType<typeof findInbox>>>): Promise<PreparedSend | Response> {
  let input: Record<string, unknown>;
  try {
    input = await c.req.json() as Record<string, unknown>;
  } catch {
    return apiError(400, "invalid_json", "Request body must be valid JSON.");
  }
  if (input.track_opens === true) {
    return apiError(501, "track_opens_unsupported", "Open tracking is not implemented by the Onflare Mail MVP.", "Omit track_opens.");
  }
  const to = asArray(input.to);
  const cc = asArray(input.cc);
  const bcc = asArray(input.bcc);
  if (to.length + cc.length + bcc.length > 50) return apiError(400, "too_many_recipients", "Cloudflare Email Service allows at most 50 recipients.");
  const parsedAttachments = parseOutboundAttachments(input.attachments);
  if (parsedAttachments.error) return apiError(400, "invalid_attachment", parsedAttachments.error);
  const headers = input.headers && typeof input.headers === "object" && !Array.isArray(input.headers)
    ? Object.fromEntries(Object.entries(input.headers as Record<string, unknown>).filter(([, value]) => typeof value === "string") as Array<[string, string]>)
    : {};
  return {
    inbox,
    input,
    to,
    cc,
    bcc,
    replyTo: asArray(input.reply_to),
    labels: asArray(input.labels),
    headers,
    attachments: parsedAttachments.attachments ?? [],
  };
}

async function sendPrepared(env: Env, prepared: PreparedSend, threading: { threadId: string; inReplyTo?: string; references: string[]; subject: string }): Promise<Response> {
  if (!prepared.to.length && !prepared.cc.length && !prepared.bcc.length) return apiError(400, "missing_recipients", "At least one to, cc, or bcc recipient is required.");
  const operationId = crypto.randomUUID();
  const timestamp = nowIso();
  const stub = mailbox(env, prepared.inbox.inbox_id);
  const bodies = withSignature(
    prepared.inbox,
    typeof prepared.input.text === "string" ? prepared.input.text : undefined,
    typeof prepared.input.html === "string" ? prepared.input.html : undefined,
  );
  const requestRecord = { input: prepared.input, threading };
  await stub.recordOutboundOperation(operationId, requestRecord, threading.threadId);

  const sendPayload = {
    ...(prepared.to.length ? { to: prepared.to } : {}),
    ...(prepared.cc.length ? { cc: prepared.cc } : {}),
    ...(prepared.bcc.length ? { bcc: prepared.bcc } : {}),
    from: prepared.inbox.display_name ? { email: prepared.inbox.email, name: prepared.inbox.display_name } : prepared.inbox.email,
    subject: threading.subject,
    ...(prepared.replyTo.length ? { replyTo: prepared.replyTo[0]! } : {}),
    ...(bodies.text !== undefined ? { text: bodies.text } : {}),
    ...(bodies.html !== undefined ? { html: bodies.html } : {}),
    ...(prepared.attachments.length ? {
      attachments: prepared.attachments.map((attachment) => ({
        filename: attachment.filename,
        type: attachment.contentType,
        disposition: attachment.contentDisposition,
        ...(attachment.contentDisposition === "inline" ? { contentId: attachment.contentId ?? attachment.filename } : {}),
        content: attachment.content,
      })),
    } : {}),
    headers: {
      ...prepared.headers,
      ...(threading.inReplyTo ? { "In-Reply-To": threading.inReplyTo } : {}),
      ...(threading.references.length ? { References: threading.references.join(" ") } : {}),
    },
  };

  let result: EmailSendResult;
  try {
    result = await env.EMAIL.send(sendPayload as EmailMessageBuilder);
  } catch (error) {
    return apiError(502, "email_send_failed", error instanceof Error ? error.message : "Cloudflare Email Service rejected the send.");
  }

  const providerMessageId = normalizeProviderMessageId(result.messageId, env.DEPLOYMENT_DOMAIN);
  const from = senderAddress(prepared.inbox);
  const raw = buildRawMessage({
    messageId: providerMessageId,
    from,
    replyTo: prepared.replyTo,
    to: prepared.to,
    cc: prepared.cc,
    subject: threading.subject,
    ...(bodies.text !== undefined ? { text: bodies.text } : {}),
    ...(bodies.html !== undefined ? { html: bodies.html } : {}),
    ...(threading.inReplyTo ? { inReplyTo: threading.inReplyTo } : {}),
    references: threading.references,
    headers: prepared.headers,
    attachments: prepared.attachments,
    date: timestamp,
  });
  await stub.finalizeOutbound({
    operationId,
    inboxId: prepared.inbox.inbox_id,
    providerMessageId,
    threadId: threading.threadId,
    labels: prepared.labels,
    timestamp,
    from,
    replyTo: prepared.replyTo,
    to: prepared.to,
    cc: prepared.cc,
    bcc: prepared.bcc,
    subject: threading.subject,
    ...(bodies.text !== undefined ? { text: bodies.text } : {}),
    ...(bodies.html !== undefined ? { html: bodies.html } : {}),
    attachments: prepared.attachments,
    ...(threading.inReplyTo ? { inReplyTo: threading.inReplyTo } : {}),
    references: threading.references,
    headers: prepared.headers,
    raw,
  });
  await controlPlaneDb(env).prepare("INSERT OR IGNORE INTO outbound_index (provider_message_id, inbox_id, operation_id, created_at) VALUES (?, ?, ?, ?)")
    .bind(providerMessageId, prepared.inbox.inbox_id, operationId, timestamp).run();
  return jsonResponse({ message_id: providerMessageId, thread_id: threading.threadId });
}

async function requireInbox(env: Env, organizationId: string, inboxId: string) {
  const row = await findInbox(env, inboxId);
  if (!row || row.organization_id !== organizationId) return null;
  return row;
}

app.use("/v0/*", async (c, next) => {
  if (c.req.path.startsWith("/v0/downloads/")) return next();
  const auth = await authenticate(c.req.raw, c.env as Env);
  if (!auth) {
    return apiError(401, "unauthenticated", "A valid bearer API key is required.", "Set Authorization: Bearer <api key>.");
  }
  c.set("organizationId", auth.organizationId);
  await next();
});

app.get("/admin", (c) => c.redirect("/admin/", 308));

app.route("/admin/api", adminApi);

app.all("/admin/api/v0/*", async (c) => {
  const env = c.env as Env;
  const session = await authenticateAdminSession(c.req.raw, env);
  if (!session) {
    return adminApiError(401, "admin_unauthenticated", "A valid admin session is required.", "Sign in through the control panel.");
  }
  if (!isUnrestrictedAdminSession(session)) {
    return adminApiError(403, "admin_password_change_required", "The initial admin password must be changed before using this endpoint.");
  }

  const url = new URL(c.req.url);
  const downstreamPath = url.pathname.slice("/admin/api".length);
  const headers = new Headers();
  const contentType = c.req.header("content-type");
  const accept = c.req.header("accept");
  if (contentType) headers.set("content-type", contentType);
  if (accept) headers.set("accept", accept);
  headers.set("authorization", `Bearer ${await resolveRootApiKey(env)}`);
  const method = c.req.method;
  const body = method === "GET" || method === "HEAD" ? undefined : await c.req.raw.arrayBuffer();
  // Preserve the public origin so downstream absolute URLs (signed downloads) resolve for the operator's browser.
  const downstream = await app.fetch(new Request(`${url.origin}${downstreamPath}${url.search}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  }), env, c.executionCtx);

  const responseHeaders = new Headers(downstream.headers);
  const connection = responseHeaders.get("connection");
  if (connection) {
    for (const name of connection.split(",").map((part) => part.trim()).filter(Boolean)) responseHeaders.delete(name);
  }
  for (const name of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]) {
    responseHeaders.delete(name);
  }
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  return new Response(downstream.body, { status: downstream.status, headers: responseHeaders });
});

const adminEndpointNotFound = (): Response => adminApiError(404, "admin_not_found", "The admin API endpoint does not exist.");
app.all("/admin/api", adminEndpointNotFound);
app.all("/admin/api/*", adminEndpointNotFound);

async function signedDownload(env: Env, base: string, kind: "raw" | "attachment", inboxId: string, messageId: string, attachmentId = ""): Promise<{ download_url: string; expires_at: string }> {
  const expires = Math.floor(Date.now() / 1000) + 15 * 60;
  const canonical = [kind, inboxId, messageId, attachmentId, String(expires)].join("\n");
  const signature = await hmacSha256Hex(await resolveSigningSecret(env), canonical);
  const urlBase = base.replace(/\/$/, "");
  const extra = kind === "attachment" ? `/${encodeURIComponent(attachmentId)}` : "";
  return {
    download_url: `${urlBase}/v0/downloads/${kind}/${encodeURIComponent(inboxId)}/${encodeURIComponent(messageId)}${extra}?expires=${expires}&signature=${signature}`,
    expires_at: new Date(expires * 1000).toISOString(),
  };
}

async function validateSignedDownload(env: Env, c: { req: { path: string; query(name: string): string | undefined } }, kind: "raw" | "attachment", inboxId: string, messageId: string, attachmentId = ""): Promise<boolean> {
  const expires = c.req.query("expires") ?? "";
  const signature = c.req.query("signature") ?? "";
  if (!expires || !signature || Number(expires) * 1000 < Date.now()) return false;
  const canonical = [kind, inboxId, messageId, attachmentId, expires].join("\n");
  const expected = await hmacSha256Hex(await resolveSigningSecret(env), canonical);
  return timingSafeStringEqual(expected, signature);
}

function serializeWebhook(row: Record<string, unknown>, includeSecret = false): Record<string, unknown> {
  return {
    webhook_id: row.webhook_id,
    url: row.url,
    event_types: JSON.parse(String(row.event_types_json ?? "[]")),
    ...(row.inbox_ids_json ? { inbox_ids: JSON.parse(String(row.inbox_ids_json)) } : {}),
    enabled: Boolean(row.enabled),
    ...(includeSecret ? { secret: row.secret } : {}),
    ...(row.client_id ? { client_id: row.client_id } : {}),
    ...(row.metadata_json ? { metadata: JSON.parse(String(row.metadata_json)) } : {}),
    updated_at: row.updated_at,
    created_at: row.created_at,
  };
}

function eventInboxId(event: Record<string, unknown>): string | null {
  for (const key of ["message", "send", "delivery", "bounce", "complaint", "reject"]) {
    const child = event[key];
    if (child && typeof child === "object" && typeof (child as Record<string, unknown>).inbox_id === "string") return (child as Record<string, unknown>).inbox_id as string;
  }
  return null;
}

async function insertEventAndDeliveries(env: Env, event: Record<string, unknown>): Promise<void> {
  const eventId = String(event.event_id);
  const eventType = String(event.event_type);
  const inboxId = eventInboxId(event);
  const now = nowIso();
  await controlPlaneDb(env).prepare("INSERT OR IGNORE INTO events (event_id, organization_id, event_type, inbox_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(eventId, DEFAULT_ORGANIZATION_ID, eventType, inboxId, JSON.stringify(event), now).run();
  const webhooks = await controlPlaneDb(env).prepare("SELECT * FROM webhooks WHERE organization_id = ? AND enabled = 1").bind(DEFAULT_ORGANIZATION_ID).all<Record<string, unknown>>();
  const matches = (webhooks.results ?? []).filter((webhook) => {
    const eventTypes = JSON.parse(String(webhook.event_types_json ?? "[]")) as string[];
    const inboxIds = webhook.inbox_ids_json ? JSON.parse(String(webhook.inbox_ids_json)) as string[] : null;
    return eventTypes.includes(eventType) && (!inboxIds?.length || (inboxId !== null && inboxIds.includes(inboxId)));
  });
  if (!matches.length) return;
  const deliveries = matches.map((webhook) => ({ delivery_id: crypto.randomUUID(), webhook_id: String(webhook.webhook_id) }));
  for (const delivery of deliveries) {
    await controlPlaneDb(env).prepare("INSERT OR IGNORE INTO webhook_deliveries (delivery_id, webhook_id, event_id, status, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)")
      .bind(delivery.delivery_id, delivery.webhook_id, eventId, "pending", now, now).run();
  }
  await env.WEBHOOK_QUEUE.sendBatch(deliveries.map((delivery) => ({ body: { delivery_id: delivery.delivery_id }, contentType: "json" as const })));
}

async function deliverWebhook(env: Env, deliveryId: string): Promise<"success" | "missing"> {
  const row = await controlPlaneDb(env).prepare(`SELECT webhook_deliveries.*, webhooks.url, webhooks.secret, webhooks.custom_headers_json, events.payload_json
    FROM webhook_deliveries
    JOIN webhooks ON webhooks.webhook_id = webhook_deliveries.webhook_id
    JOIN events ON events.event_id = webhook_deliveries.event_id
    WHERE webhook_deliveries.delivery_id = ?`).bind(deliveryId).first<Record<string, unknown>>();
  if (!row || row.status === "success") return "missing";
  const payload = String(row.payload_json);
  const event = JSON.parse(payload) as Record<string, unknown>;
  const timestamp = Math.floor(Date.now() / 1000);
  const secret = String(row.secret);
  const signature = await hmacSha256Base64(secret, `${String(event.event_id)}.${timestamp}.${payload}`);
  const customHeaders = row.custom_headers_json ? JSON.parse(String(row.custom_headers_json)) as Record<string, string> : {};
  const headers = new Headers({
    "content-type": "application/json",
    "svix-id": String(event.event_id),
    "svix-timestamp": String(timestamp),
    "svix-signature": `v1,${signature}`,
    "user-agent": "OnflareMail-Webhook/0.1",
  });
  for (const [name, value] of Object.entries(customHeaders)) headers.set(name, value);
  const now = nowIso();
  try {
    const response = await fetch(String(row.url), { method: "POST", headers, body: payload });
    const responseText = (await response.text()).slice(0, 4000);
    if (!response.ok) throw new Error(`webhook endpoint returned ${response.status}: ${responseText}`);
    await controlPlaneDb(env).prepare("UPDATE webhook_deliveries SET status = 'success', attempts = attempts + 1, response_status = ?, response_body = ?, last_attempt_at = ?, updated_at = ? WHERE delivery_id = ?")
      .bind(response.status, responseText, now, now, deliveryId).run();
    return "success";
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 4000) : "delivery failed";
    await controlPlaneDb(env).prepare("UPDATE webhook_deliveries SET status = 'failed', attempts = attempts + 1, last_error = ?, last_attempt_at = ?, updated_at = ? WHERE delivery_id = ?")
      .bind(message, now, now, deliveryId).run();
    throw error;
  }
}

app.get("/v0/inboxes", async (c) => {
  const env = c.env as Env;
  const organizationId = c.get("organizationId");
  const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 100);
  const offset = Math.max(Number(c.req.query("page_token") ?? 0) || 0, 0);
  const result = await controlPlaneDb(env).prepare(
    `SELECT * FROM inboxes WHERE organization_id = ?
     ORDER BY created_at DESC, inbox_id DESC LIMIT ? OFFSET ?`,
  ).bind(organizationId, limit + 1, offset).all<InboxRow>();
  const rows = result.results ?? [];
  const page = rows.slice(0, limit);
  return jsonResponse({
    count: page.length,
    limit,
    ...(rows.length > limit ? { next_page_token: String(offset + limit) } : {}),
    inboxes: page.map((row) => serializeInbox(row)),
  });
});

app.post("/v0/inboxes", async (c) => {
  const env = c.env as Env;
  const organizationId = c.get("organizationId");
  let body: Record<string, unknown>;
  try {
    body = await c.req.json() as Record<string, unknown>;
  } catch {
    return apiError(400, "invalid_json", "Request body must be valid JSON.");
  }

  const clientId = typeof body.client_id === "string" && body.client_id ? body.client_id : null;
  if (clientId) {
    const existing = await findInboxByClientId(env, organizationId, clientId);
    if (existing) return jsonResponse(serializeInbox(existing));
  }

  const deploymentDomain = env.DEPLOYMENT_DOMAIN.toLowerCase();
  const domain = typeof body.domain === "string" && body.domain ? body.domain.toLowerCase() : deploymentDomain;
  if (domain !== deploymentDomain) {
    return apiError(422, "domain_not_available", "This deployment can create inboxes only on its configured deployment domain.", `Use domain ${deploymentDomain} or omit domain.`);
  }

  const username = typeof body.username === "string" && body.username ? body.username.toLowerCase() : generateUsername();
  if (!/^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/.test(username)) {
    return apiError(400, "invalid_username", "Username must contain only lowercase letters, numbers, dots, underscores, and hyphens.");
  }

  const email = normalizeEmail(`${username}@${domain}`);
  if (!isValidEmail(email)) {
    return apiError(400, "invalid_email", "The requested inbox address is not valid.");
  }

  const now = nowIso();
  const signature = body.signature && typeof body.signature === "object" ? JSON.stringify(body.signature) : null;
  const metadata = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? JSON.stringify(body.metadata) : null;
  const status = typeof body.status === "string" ? body.status : null;
  if (status && !["active", "inactive", "deactivated"].includes(status)) {
    return apiError(400, "invalid_status", "Status must be active, inactive, or deactivated.");
  }

  try {
    await controlPlaneDb(env).prepare(
      `INSERT INTO inboxes (
        inbox_id, organization_id, email, display_name, client_id, status,
        deactivate_at, signature_json, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      email,
      organizationId,
      email,
      typeof body.display_name === "string" ? body.display_name : null,
      clientId,
      status === "active" ? null : status,
      typeof body.deactivate_at === "string" ? body.deactivate_at : null,
      signature,
      metadata,
      now,
      now,
    ).run();
  } catch (error) {
    if (String(error).includes("UNIQUE")) {
      return apiError(422, "inbox_already_exists", "An inbox with this address already exists.");
    }
    throw error;
  }

  const row = await findInbox(env, email);
  if (!row) return apiError(500, "inbox_creation_failed", "The inbox could not be read after creation.");
  return jsonResponse(serializeInbox(row));
});

app.get("/v0/inboxes/:inbox_id", async (c) => {
  const env = c.env as Env;
  const row = await findInbox(env, c.req.param("inbox_id"));
  if (!row || row.organization_id !== c.get("organizationId")) {
    return apiError(404, "inbox_not_found", "The inbox does not exist.");
  }
  return jsonResponse(serializeInbox(row));
});

app.get("/v0/inboxes/:inbox_id/messages", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const result = await mailbox(env, inbox.inbox_id).listMessages({
    limit: Number(c.req.query("limit") ?? 50) || 50,
    pageToken: c.req.query("page_token"),
    ascending: c.req.query("ascending") === "true",
  });
  return jsonResponse(result);
});

app.get("/v0/inboxes/:inbox_id/messages/search", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const direction = c.req.query("direction");
  if (direction !== undefined && direction !== "inbound" && direction !== "outbound") {
    return apiError(400, "invalid_direction", "The direction filter must be inbound or outbound.");
  }
  const hasAttachmentParam = c.req.query("has_attachment");
  if (hasAttachmentParam !== undefined && hasAttachmentParam !== "true" && hasAttachmentParam !== "false") {
    return apiError(400, "invalid_has_attachment", "The has_attachment filter must be true or false.");
  }
  const result = await mailbox(env, inbox.inbox_id).searchMessages({
    query: c.req.query("q"),
    from: c.req.query("from"),
    to: c.req.query("to"),
    subject: c.req.query("subject"),
    dateStart: c.req.query("date_start"),
    dateEnd: c.req.query("date_end"),
    direction,
    hasAttachment: hasAttachmentParam === undefined ? undefined : hasAttachmentParam === "true",
    limit: Number(c.req.query("limit") ?? 50) || 50,
    pageToken: c.req.query("page_token"),
    ascending: c.req.query("ascending") === "true",
  });
  return jsonResponse(result);
});

app.post("/v0/inboxes/:inbox_id/messages/send", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  if (inbox.status === "deactivated") return apiError(403, "inbox_deactivated", "The inbox is deactivated.");
  const prepared = await parseSendRequest(c, inbox);
  if (prepared instanceof Response) return prepared;
  const subject = typeof prepared.input.subject === "string" ? prepared.input.subject : "";
  return sendPrepared(env, prepared, { threadId: crypto.randomUUID(), references: [], subject });
});

app.post("/v0/inboxes/:inbox_id/messages/:message_id/reply", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const messageId = c.req.param("message_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  if (inbox.status === "deactivated") return apiError(403, "inbox_deactivated", "The inbox is deactivated.");
  const stub = mailbox(env, inbox.inbox_id);
  const original = await stub.getMessage(messageId) as Record<string, unknown> | null;
  if (!original) return apiError(404, "message_not_found", "The message does not exist.");
  const prepared = await parseSendRequest(c, inbox);
  if (prepared instanceof Response) return prepared;
  const derived = deriveReplyFields(original, inbox.email, messageId, prepared.input.reply_all === true);
  // Any defined non-null recipient field is explicit intent and suppresses derivation —
  // arrays and strings including empty ones, and even malformed types: a type-confused
  // payload ({"to": {"email": ...}}) must fail loud downstream rather than silently fall
  // through to attacker-influenced derivation. Absent/null fields derive.
  // Empty-everything then fails the missing-recipients check in sendPrepared instead
  // of mailing derived recipients.
  const explicitRecipients = ["to", "cc", "bcc"].some((key) => prepared.input[key] !== undefined && prepared.input[key] !== null);
  if (!explicitRecipients) {
    prepared.to = derived.to;
    prepared.cc = derived.cc;
  }
  if (prepared.to.length + prepared.cc.length + prepared.bcc.length > 50) {
    return apiError(400, "too_many_recipients", "Cloudflare Email Service allows at most 50 recipients.");
  }
  return sendPrepared(env, prepared, {
    threadId: String(original.thread_id),
    inReplyTo: messageId,
    references: derived.references,
    subject: derived.subject,
  });
});

type ReplyDerivation = {
  to: string[];
  cc: string[];
  subject: string;
  references: string[];
};

// Shared recipient/subject/threading derivation for replies. Replying to an outbound message is a
// follow-up and re-addresses the original recipients; replying to an inbound message targets its
// Reply-To when present, else its sender. Reply-all copies the remaining original recipients except
// the inbox itself and anyone already in to.
function deriveReplyFields(original: Record<string, unknown>, inboxEmail: string, messageId: string, replyAll: boolean): ReplyDerivation {
  const extract = (addresses: unknown): string[] =>
    (Array.isArray(addresses) ? addresses : [])
      .map((address) => parseFirstTopLevelAddress(String(address)))
      .filter((address) => address.length > 0 && isPlausibleAddrSpec(address));
  const normalizedInbox = inboxEmail.toLowerCase();
  // Dedupe case-insensitively and drop the inbox itself: reply-all must not self-copy,
  // even when header casing differs from the canonical inbox address. Display case is
  // preserved from the first occurrence.
  const dedupe = (addresses: string[]): string[] => {
    const seen = new Set<string>();
    return addresses.filter((address) => {
      const key = address.toLowerCase();
      if (key === normalizedInbox || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const replyTargets = extract(original.reply_to).length
    ? extract(original.reply_to)
    : extract([original.from]);
  let to: string[];
  let cc: string[] = [];
  if (original.direction === "outbound") {
    // Following up one's own outbound message re-addresses its primary recipients;
    // reply-all additionally copies the original cc recipients, matching client norms.
    // When the primary list is empty after filtering — cc-only originals, or recipients
    // that were the inbox itself — the cc audience is promoted into `to`: they are the
    // only visible recipients, and a follow-up must never fall back to the inbox itself.
    // Bcc is never auto-copied — hidden recipients must stay a deliberate choice.
    to = dedupe(extract(original.to));
    if (!to.length) to = dedupe(extract(original.cc));
    if (replyAll) cc = extract(original.cc);
  } else {
    to = dedupe(replyTargets);
    if (replyAll) cc = extract([...(Array.isArray(original.to) ? original.to : []), ...(Array.isArray(original.cc) ? original.cc : [])]);
  }
  const toKeys = new Set(to.map((address) => address.toLowerCase()));
  cc = dedupe(cc).filter((address) => !toKeys.has(address.toLowerCase()));
  const originalSubject = typeof original.subject === "string" ? original.subject : "";
  return {
    to,
    cc,
    subject: /^re\s*:/i.test(originalSubject) ? originalSubject : `Re: ${originalSubject}`,
    // References grow by one per generation and the inbound chain is attacker-controlled,
    // so the carried set is capped: enough ancestry for threading context without letting
    // a stuffed chain eventually push every reply past provider header-size limits.
    references: [...new Set([...(Array.isArray(original.references) ? original.references as string[] : []), messageId])].slice(-20),
  };
}

type ParsedDraftBody = {
  input: Record<string, unknown>;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string[];
  labels: string[];
  headers: Record<string, string>;
  attachments: OutboundAttachmentInput[];
  inReplyTo?: string;
  replyAll: boolean;
  clientId?: string;
};

function parseDraftBody(input: Record<string, unknown>): ParsedDraftBody | Response {
  if (input.track_opens === true) {
    return apiError(501, "track_opens_unsupported", "Open tracking is not implemented by the Onflare Mail MVP.", "Omit track_opens.");
  }
  if (input.forward_of !== undefined) {
    return apiError(501, "forward_drafts_unsupported", "Forward drafts are not implemented yet.", "Omit forward_of and copy the content into a plain draft.");
  }
  if (input.send_at !== undefined) {
    return apiError(501, "scheduled_send_unsupported", "Scheduled draft sending is not implemented yet.", "Omit send_at and send the draft explicitly.");
  }
  const to = asArray(input.to);
  const cc = asArray(input.cc);
  const bcc = asArray(input.bcc);
  if (to.length + cc.length + bcc.length > 50) return apiError(400, "too_many_recipients", "Cloudflare Email Service allows at most 50 recipients.");
  const parsedAttachments = parseOutboundAttachments(input.attachments);
  if (parsedAttachments.error) return apiError(400, "invalid_attachment", parsedAttachments.error);
  const headers = input.headers && typeof input.headers === "object" && !Array.isArray(input.headers)
    ? Object.fromEntries(Object.entries(input.headers as Record<string, unknown>).filter(([, value]) => typeof value === "string") as Array<[string, string]>)
    : {};
  return {
    input,
    to,
    cc,
    bcc,
    replyTo: asArray(input.reply_to),
    labels: asArray(input.labels),
    headers,
    attachments: parsedAttachments.attachments ?? [],
    ...(typeof input.in_reply_to === "string" && input.in_reply_to ? { inReplyTo: input.in_reply_to } : {}),
    replyAll: input.reply_all === true,
    ...(typeof input.client_id === "string" && input.client_id ? { clientId: input.client_id } : {}),
  };
}

async function readJsonBody(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown> | Response> {
  try {
    const input = await c.req.json() as unknown;
    if (!input || typeof input !== "object" || Array.isArray(input)) return apiError(400, "invalid_json", "Request body must be a JSON object.");
    return input as Record<string, unknown>;
  } catch {
    return apiError(400, "invalid_json", "Request body must be valid JSON.");
  }
}

app.post("/v0/inboxes/:inbox_id/drafts", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const body = await readJsonBody(c);
  if (body instanceof Response) return body;
  const parsed = parseDraftBody(body);
  if (parsed instanceof Response) return parsed;
  const stub = mailbox(env, inbox.inbox_id);

  if (parsed.clientId) {
    const existing = await stub.findDraftByClientId(inbox.inbox_id, parsed.clientId);
    if (existing) return jsonResponse(existing);
  }

  let threadId: string | undefined;
  let references: string[] = [];
  let subject = typeof parsed.input.subject === "string" ? parsed.input.subject : undefined;
  if (parsed.inReplyTo) {
    const original = await stub.getMessage(parsed.inReplyTo) as Record<string, unknown> | null;
    if (!original) return apiError(404, "message_not_found", "The message being replied to does not exist.");
    threadId = String(original.thread_id);
    const derived = deriveReplyFields(original, inbox.email, parsed.inReplyTo, parsed.replyAll);
    references = derived.references;
    const explicitRecipients = ["to", "cc", "bcc"].some((key) => parsed.input[key] !== undefined && parsed.input[key] !== null);
    if (!explicitRecipients) {
      parsed.to = derived.to;
      parsed.cc = derived.cc;
    }
    if (subject === undefined) subject = derived.subject;
  }
  if (parsed.to.length + parsed.cc.length + parsed.bcc.length > 50) {
    return apiError(400, "too_many_recipients", "Cloudflare Email Service allows at most 50 recipients.");
  }

  const draftId = `draft_${randomToken(16)}`;
  const draft = await stub.createDraft({
    draftId,
    inboxId: inbox.inbox_id,
    ...(threadId ? { threadId } : {}),
    ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
    references,
    ...(parsed.clientId ? { clientId: parsed.clientId } : {}),
    labels: parsed.labels,
    replyTo: parsed.replyTo,
    to: parsed.to,
    cc: parsed.cc,
    bcc: parsed.bcc,
    ...(subject !== undefined ? { subject } : {}),
    ...(typeof parsed.input.text === "string" ? { text: parsed.input.text } : {}),
    ...(typeof parsed.input.html === "string" ? { html: parsed.input.html } : {}),
    headers: parsed.headers,
    attachments: parsed.attachments,
  });
  return jsonResponse(draft, 201);
});

app.get("/v0/inboxes/:inbox_id/drafts", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const result = await mailbox(env, inbox.inbox_id).listDrafts({
    limit: Number(c.req.query("limit") ?? 50) || 50,
    pageToken: c.req.query("page_token"),
  });
  return jsonResponse(result);
});

app.get("/v0/inboxes/:inbox_id/drafts/:draft_id", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const draft = await mailbox(env, inbox.inbox_id).getDraft(c.req.param("draft_id"));
  if (!draft) return apiError(404, "draft_not_found", "The draft does not exist.");
  return jsonResponse(draft);
});

app.patch("/v0/inboxes/:inbox_id/drafts/:draft_id", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const body = await readJsonBody(c);
  if (body instanceof Response) return body;
  if (body.forward_of !== undefined || body.send_at !== undefined || body.in_reply_to !== undefined || body.client_id !== undefined) {
    return apiError(400, "immutable_draft_field", "A draft's kind, threading, and client ID are fixed at creation.");
  }
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
  const patch: Record<string, unknown> = {};
  if (has("to") || has("cc") || has("bcc")) {
    const to = has("to") ? (body.to === null ? null : asArray(body.to)) : undefined;
    const cc = has("cc") ? (body.cc === null ? null : asArray(body.cc)) : undefined;
    const bcc = has("bcc") ? (body.bcc === null ? null : asArray(body.bcc)) : undefined;
    const total = (to?.length ?? 0) + (cc?.length ?? 0) + (bcc?.length ?? 0);
    if (total > 50) return apiError(400, "too_many_recipients", "Cloudflare Email Service allows at most 50 recipients.");
    if (to !== undefined) patch.to = to;
    if (cc !== undefined) patch.cc = cc;
    if (bcc !== undefined) patch.bcc = bcc;
  }
  if (has("reply_to")) patch.replyTo = body.reply_to === null ? null : asArray(body.reply_to);
  if (has("labels")) patch.labels = body.labels === null ? null : asArray(body.labels);
  if (has("subject")) patch.subject = typeof body.subject === "string" ? body.subject : null;
  if (has("text")) patch.text = typeof body.text === "string" ? body.text : null;
  if (has("html")) patch.html = typeof body.html === "string" ? body.html : null;
  if (has("headers")) {
    patch.headers = body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)
      ? Object.fromEntries(Object.entries(body.headers as Record<string, unknown>).filter(([, value]) => typeof value === "string") as Array<[string, string]>)
      : null;
  }
  if (has("attachments")) {
    const parsedAttachments = parseOutboundAttachments(body.attachments);
    if (parsedAttachments.error) return apiError(400, "invalid_attachment", parsedAttachments.error);
    patch.attachments = parsedAttachments.attachments ?? [];
  }
  const draft = await mailbox(env, inbox.inbox_id).updateDraft(c.req.param("draft_id"), patch);
  if (!draft) return apiError(404, "draft_not_found", "The draft does not exist.");
  return jsonResponse(draft);
});

app.delete("/v0/inboxes/:inbox_id/drafts/:draft_id", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const deleted = await mailbox(env, inbox.inbox_id).deleteDraft(c.req.param("draft_id"));
  if (!deleted) return apiError(404, "draft_not_found", "The draft does not exist.");
  return jsonResponse({ success: true });
});

app.post("/v0/inboxes/:inbox_id/drafts/:draft_id/send", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  if (inbox.status === "deactivated") return apiError(403, "inbox_deactivated", "The inbox is deactivated.");
  const stub = mailbox(env, inbox.inbox_id);
  const prepared0 = await stub.prepareDraftSend(c.req.param("draft_id")) as { draft: Record<string, unknown>; attachments: OutboundAttachmentInput[] } | null;
  if (!prepared0) return apiError(404, "draft_not_found", "The draft does not exist.");
  const { draft, attachments } = prepared0;
  const stringField = (key: string): string[] => {
    const value = draft[key];
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  };
  if (stringField("to").length + stringField("cc").length + stringField("bcc").length > 50) {
    return apiError(400, "too_many_recipients", "Cloudflare Email Service allows at most 50 recipients. Edit the draft to remove recipients first.");
  }
  const response = await sendPrepared(env, {
    inbox,
    input: {
      ...(typeof draft.text === "string" ? { text: draft.text } : {}),
      ...(typeof draft.html === "string" ? { html: draft.html } : {}),
    },
    to: stringField("to"),
    cc: stringField("cc"),
    bcc: stringField("bcc"),
    replyTo: stringField("reply_to"),
    labels: stringField("labels"),
    headers: draft.headers && typeof draft.headers === "object" && !Array.isArray(draft.headers) ? draft.headers as Record<string, string> : {},
    attachments,
  }, {
    threadId: typeof draft.thread_id === "string" ? draft.thread_id : crypto.randomUUID(),
    ...(typeof draft.in_reply_to === "string" ? { inReplyTo: draft.in_reply_to } : {}),
    references: stringField("references"),
    subject: typeof draft.subject === "string" ? draft.subject : "",
  });
  if (response.status < 300) await stub.deleteDraft(c.req.param("draft_id"));
  return response;
});

app.get("/v0/inboxes/:inbox_id/threads", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const result = await mailbox(env, inbox.inbox_id).listThreads({
    limit: Number(c.req.query("limit") ?? 50) || 50,
    pageToken: c.req.query("page_token"),
    ascending: c.req.query("ascending") === "true",
  });
  return jsonResponse(result);
});

app.get("/v0/inboxes/:inbox_id/threads/:thread_id", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const thread = await mailbox(env, inbox.inbox_id).getThread(c.req.param("thread_id"), {
    limit: Number(c.req.query("limit") ?? 100) || 100,
    pageToken: c.req.query("page_token"),
  });
  if (!thread) return apiError(404, "thread_not_found", "The thread does not exist.");
  return jsonResponse(thread);
});

app.get("/v0/inboxes/:inbox_id/messages/:message_id", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const messageId = c.req.param("message_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const message = await mailbox(env, inbox.inbox_id).getMessage(messageId);
  if (!message) return apiError(404, "message_not_found", "The message does not exist.");
  return jsonResponse(message);
});

app.get("/v0/inboxes/:inbox_id/messages/:message_id/raw", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const messageId = c.req.param("message_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const raw = await mailbox(env, inbox.inbox_id).getRawMessage(messageId) as { message_id: string; size: number } | null;
  if (!raw) return apiError(404, "raw_message_not_found", "The raw message does not exist.");
  return jsonResponse({ message_id: messageId, size: raw.size, ...(await signedDownload(env, new URL(c.req.url).origin, "raw", inbox.inbox_id, messageId)) });
});

app.get("/v0/inboxes/:inbox_id/messages/:message_id/attachments/:attachment_id", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const messageId = c.req.param("message_id");
  const attachmentId = c.req.param("attachment_id");
  const inbox = await requireInbox(env, c.get("organizationId"), inboxId);
  if (!inbox) return apiError(404, "inbox_not_found", "The inbox does not exist.");
  const attachment = await mailbox(env, inbox.inbox_id).getAttachment(messageId, attachmentId) as Record<string, unknown> | null;
  if (!attachment) return apiError(404, "attachment_not_found", "The attachment does not exist.");
  delete attachment.r2_key;
  return jsonResponse({ ...attachment, message_id: messageId, ...(await signedDownload(env, new URL(c.req.url).origin, "attachment", inbox.inbox_id, messageId, attachmentId)) });
});

app.get("/v0/downloads/raw/:inbox_id/:message_id", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const messageId = c.req.param("message_id");
  if (!await validateSignedDownload(env, c, "raw", inboxId, messageId)) return apiError(403, "invalid_download_signature", "The download URL is invalid or expired.");
  const raw = await mailbox(env, inboxId).getRawMessage(messageId) as { raw_key: string } | null;
  const object = raw ? await env.EMAIL_BUCKET.get(raw.raw_key) : null;
  if (!object) return apiError(404, "raw_message_not_found", "The raw message does not exist.");
  return new Response(object.body, {
    headers: {
      "content-type": "message/rfc822",
      "content-length": String(object.size),
      "content-disposition": downloadContentDisposition(null, "message.eml"),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
});

app.get("/v0/downloads/attachment/:inbox_id/:message_id/:attachment_id", async (c) => {
  const env = c.env as Env;
  const inboxId = c.req.param("inbox_id");
  const messageId = c.req.param("message_id");
  const attachmentId = c.req.param("attachment_id");
  if (!await validateSignedDownload(env, c, "attachment", inboxId, messageId, attachmentId)) return apiError(403, "invalid_download_signature", "The download URL is invalid or expired.");
  const attachment = await mailbox(env, inboxId).getAttachment(messageId, attachmentId) as Record<string, unknown> | null;
  if (!attachment) return apiError(404, "attachment_not_found", "The attachment does not exist.");
  const object = await env.EMAIL_BUCKET.get(String(attachment.r2_key));
  if (!object) return apiError(404, "attachment_not_found", "The attachment does not exist.");
  return new Response(object.body, {
    headers: {
      "content-type": String(attachment.content_type ?? "application/octet-stream"),
      "content-length": String(object.size),
      "content-disposition": downloadContentDisposition(attachment.filename, "download.bin"),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
});

app.post("/v0/webhooks", async (c) => {
  const env = c.env as Env;
  const organizationId = c.get("organizationId");
  let input: Record<string, unknown>;
  try { input = await c.req.json() as Record<string, unknown>; } catch { return apiError(400, "invalid_json", "Request body must be valid JSON."); }
  const url = typeof input.url === "string" ? input.url : "";
  const eventTypes = Array.isArray(input.event_types) ? input.event_types.filter((item): item is string => typeof item === "string") : [];
  try { new URL(url); } catch { return apiError(400, "invalid_url", "url must be a valid URL."); }
  if (!eventTypes.length) return apiError(400, "missing_event_types", "event_types must contain at least one event type.");
  const clientId = typeof input.client_id === "string" ? input.client_id : undefined;
  if (clientId) {
    const existing = await controlPlaneDb(env).prepare("SELECT * FROM webhooks WHERE organization_id = ? AND client_id = ?").bind(organizationId, clientId).first<Record<string, unknown>>();
    if (existing) return jsonResponse(serializeWebhook(existing, true));
  }
  const now = nowIso();
  const row = {
    webhook_id: `wh_${randomToken(16)}`,
    organization_id: organizationId,
    url,
    secret: `whsec_${randomToken(24)}`,
    event_types_json: JSON.stringify(eventTypes),
    inbox_ids_json: Array.isArray(input.inbox_ids) ? JSON.stringify(input.inbox_ids.filter((item): item is string => typeof item === "string")) : null,
    custom_headers_json: input.custom_headers && typeof input.custom_headers === "object" ? JSON.stringify(input.custom_headers) : null,
    enabled: input.enabled === false ? 0 : 1,
    client_id: clientId ?? null,
    metadata_json: input.metadata && typeof input.metadata === "object" ? JSON.stringify(input.metadata) : null,
    created_at: now,
    updated_at: now,
  };
  await controlPlaneDb(env).prepare(`INSERT INTO webhooks (webhook_id, organization_id, url, secret, event_types_json, inbox_ids_json, custom_headers_json, enabled, client_id, metadata_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(row.webhook_id, row.organization_id, row.url, row.secret, row.event_types_json, row.inbox_ids_json, row.custom_headers_json, row.enabled, row.client_id, row.metadata_json, row.created_at, row.updated_at).run();
  return jsonResponse(serializeWebhook(row as unknown as Record<string, unknown>, true), 201);
});

app.get("/v0/webhooks", async (c) => {
  const env = c.env as Env;
  const result = await controlPlaneDb(env).prepare("SELECT * FROM webhooks WHERE organization_id = ? ORDER BY created_at DESC").bind(c.get("organizationId")).all<Record<string, unknown>>();
  const rows = result.results ?? [];
  return jsonResponse({ count: rows.length, webhooks: rows.map((row) => serializeWebhook(row)) });
});

app.get("/v0/webhooks/:webhook_id", async (c) => {
  const env = c.env as Env;
  const row = await controlPlaneDb(env).prepare("SELECT * FROM webhooks WHERE organization_id = ? AND webhook_id = ?").bind(c.get("organizationId"), c.req.param("webhook_id")).first<Record<string, unknown>>();
  if (!row) return apiError(404, "webhook_not_found", "The webhook does not exist.");
  return jsonResponse(serializeWebhook(row));
});

app.patch("/v0/webhooks/:webhook_id", async (c) => {
  const env = c.env as Env;
  const organizationId = c.get("organizationId");
  const existing = await controlPlaneDb(env).prepare("SELECT * FROM webhooks WHERE organization_id = ? AND webhook_id = ?").bind(organizationId, c.req.param("webhook_id")).first<Record<string, unknown>>();
  if (!existing) return apiError(404, "webhook_not_found", "The webhook does not exist.");
  const input = await c.req.json() as Record<string, unknown>;
  const next = { ...existing };
  if (typeof input.url === "string") next.url = input.url;
  if (Array.isArray(input.event_types)) next.event_types_json = JSON.stringify(input.event_types.filter((item): item is string => typeof item === "string"));
  if (Array.isArray(input.inbox_ids)) next.inbox_ids_json = JSON.stringify(input.inbox_ids.filter((item): item is string => typeof item === "string"));
  if (typeof input.enabled === "boolean") next.enabled = input.enabled ? 1 : 0;
  if (input.metadata && typeof input.metadata === "object") next.metadata_json = JSON.stringify(input.metadata);
  next.updated_at = nowIso();
  await controlPlaneDb(env).prepare("UPDATE webhooks SET url = ?, event_types_json = ?, inbox_ids_json = ?, enabled = ?, metadata_json = ?, updated_at = ? WHERE webhook_id = ?")
    .bind(next.url, next.event_types_json, next.inbox_ids_json, next.enabled, next.metadata_json, next.updated_at, next.webhook_id).run();
  return jsonResponse(serializeWebhook(next));
});

app.delete("/v0/webhooks/:webhook_id", async (c) => {
  const env = c.env as Env;
  await controlPlaneDb(env).prepare("DELETE FROM webhook_deliveries WHERE webhook_id = ?").bind(c.req.param("webhook_id")).run();
  await controlPlaneDb(env).prepare("DELETE FROM webhooks WHERE organization_id = ? AND webhook_id = ?").bind(c.get("organizationId"), c.req.param("webhook_id")).run();
  return jsonResponse({ success: true });
});

app.get("/v0/webhooks/:webhook_id/deliveries", async (c) => {
  const env = c.env as Env;
  const webhook = await controlPlaneDb(env).prepare("SELECT webhook_id FROM webhooks WHERE organization_id = ? AND webhook_id = ?")
    .bind(c.get("organizationId"), c.req.param("webhook_id")).first<{ webhook_id: string }>();
  if (!webhook) return apiError(404, "webhook_not_found", "The webhook does not exist.");
  const requestedLimit = Number(c.req.query("limit") ?? 50);
  const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(Math.floor(requestedLimit), 1), 100) : 50;
  const offset = Math.max(Math.floor(Number(c.req.query("page_token") ?? 0) || 0), 0);
  const result = await controlPlaneDb(env).prepare(
    `SELECT * FROM webhook_deliveries WHERE webhook_id = ?
     ORDER BY created_at DESC, delivery_id DESC LIMIT ? OFFSET ?`,
  ).bind(webhook.webhook_id, limit + 1, offset).all<Record<string, unknown>>();
  const rows = result.results ?? [];
  const page = rows.slice(0, limit);
  return jsonResponse({
    count: page.length,
    limit,
    ...(rows.length > limit ? { next_page_token: String(offset + limit) } : {}),
    deliveries: page.map((row) => ({
      delivery_id: row.delivery_id,
      webhook_id: row.webhook_id,
      event_id: row.event_id,
      status: row.status,
      attempts: row.attempts,
      ...(row.response_status !== null && row.response_status !== undefined ? { response_status: row.response_status } : {}),
      ...(row.response_body !== null && row.response_body !== undefined ? { response_body: row.response_body } : {}),
      ...(row.last_error !== null && row.last_error !== undefined ? { last_error: row.last_error } : {}),
      ...(row.last_attempt_at !== null && row.last_attempt_at !== undefined ? { last_attempt_at: row.last_attempt_at } : {}),
      created_at: row.created_at,
      updated_at: row.updated_at,
    })),
  });
});

app.get("/v0/events", async (c) => {
  const env = c.env as Env;
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 100);
  const offset = Math.max(Number(c.req.query("page_token") ?? 0) || 0, 0);
  const result = await controlPlaneDb(env).prepare("SELECT * FROM events WHERE organization_id = ? ORDER BY created_at DESC, event_id DESC LIMIT ? OFFSET ?").bind(c.get("organizationId"), limit + 1, offset).all<Record<string, unknown>>();
  const rows = (result.results ?? []).slice(0, limit);
  return jsonResponse({ count: rows.length, limit, ...((result.results?.length ?? 0) > limit ? { next_page_token: String(offset + limit) } : {}), events: rows.map((row) => JSON.parse(String(row.payload_json))) });
});

app.get("/v0/events/:event_id", async (c) => {
  const env = c.env as Env;
  const row = await controlPlaneDb(env).prepare("SELECT payload_json FROM events WHERE organization_id = ? AND event_id = ?").bind(c.get("organizationId"), c.req.param("event_id")).first<Record<string, unknown>>();
  if (!row) return apiError(404, "event_not_found", "The event does not exist.");
  return jsonResponse(JSON.parse(String(row.payload_json)));
});

app.all("/v0/*", (c) => {
  return apiError(501, "unsupported_agentmail_operation", "This AgentMail operation is not implemented by Onflare Mail.", "Use one of the documented supported endpoints.");
});

// The fake internal origin is safe here only because MCP tools never surface signed URLs
// (no download endpoint is exposed over MCP); anything user-facing must use the public origin.
async function nestedApiCall(env: Env, ctx: ExecutionContext, authorization: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: unknown }> {
  const headers = new Headers({ authorization });
  if (init.body !== undefined) headers.set("content-type", "application/json");
  const response = await app.fetch(new Request(`http://onflare-mail.internal${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  }), env, ctx);
  const body = await response.json().catch(() => ({ error: "non_json_response" }));
  return { status: response.status, body };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (new URL(request.url).pathname === "/mcp") {
      return handleMcpRequest(request, env, (path, init) => nestedApiCall(env, ctx, request.headers.get("authorization") ?? "", path, init));
    }
    return app.fetch(request, env, ctx);
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    const inboxId = normalizeEmail(message.to);
    const inbox = await findInbox(env, inboxId);
    if (!inbox || inbox.status === "deactivated") {
      if (env.FALLBACK_FORWARD_ADDRESS && message.canBeForwarded) {
        try {
          await message.forward(env.FALLBACK_FORWARD_ADDRESS);
          console.log(JSON.stringify({ event: "email_routing_fallback_forwarded", inbox_id: inboxId }));
          return;
        } catch (error) {
          console.error("fallback forwarding failed", error);
        }
      }
      message.setReject("No such inbox");
      return;
    }

    const raw = await new Response(message.raw).arrayBuffer();
    const digest = await sha256HexBytes(raw);
    const rawKey = `raw/inbound/${digest}.eml`;
    await env.EMAIL_BUCKET.put(rawKey, raw, {
      httpMetadata: { contentType: "message/rfc822" },
    });
    await mailbox(env, inbox.inbox_id).ingestInbound({
      inboxId: inbox.inbox_id,
      envelopeFrom: message.from,
      envelopeTo: message.to,
      rawKey,
      rawSize: message.rawSize,
    });
  },

  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        if (batch.queue.includes("webhook")) {
          const body = message.body as { delivery_id?: string };
          if (body.delivery_id) await deliverWebhook(env, body.delivery_id);
        } else if (batch.queue.includes("outbound")) {
          const body = message.body as Record<string, unknown>;
          const payload = body.payload && typeof body.payload === "object" ? body.payload as Record<string, unknown> : body;
          const metadata = body.metadata && typeof body.metadata === "object" ? body.metadata as Record<string, unknown> : {};
          const type = String(body.type ?? body.event_type ?? "message.delivered");
          const providerId = String(payload.messageId ?? payload.message_id ?? "");
          if (providerId) {
            const normalizedId = normalizeProviderMessageId(providerId, env.DEPLOYMENT_DOMAIN);
            const index = await controlPlaneDb(env).prepare("SELECT inbox_id FROM outbound_index WHERE provider_message_id = ? OR provider_message_id = ?").bind(providerId, normalizedId).first<{ inbox_id: string }>();
            if (index) {
              const eventType = type.includes("bounce") || type.includes("failed") ? "message.bounced" : type.includes("complaint") ? "message.complained" : type.includes("reject") ? "message.rejected" : "message.delivered";
              if (!type.includes("deferred")) {
                await mailbox(env, index.inbox_id).recordDelivery({
                  messageId: normalizedId,
                  eventType,
                  timestamp: typeof metadata.eventTimestamp === "string" ? metadata.eventTimestamp : nowIso(),
                  recipient: typeof payload.recipient === "string" ? payload.recipient : undefined,
                });
              }
            }
          }
        } else if (batch.queue.includes("event")) {
          await insertEventAndDeliveries(env, message.body as Record<string, unknown>);
        }
        message.ack();
      } catch {
        message.retry({ delaySeconds: 30 });
      }
    }
  },
} satisfies ExportedHandler<Env>;
