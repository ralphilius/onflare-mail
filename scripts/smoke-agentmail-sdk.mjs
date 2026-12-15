import { AgentMailClient } from "agentmail";

const baseUrl = process.env.OPENAGENTMAIL_BASE_URL ?? "https://onflare-mail.example.com";
const apiKey = process.env.API_KEY;
const liveSend = process.argv.includes("--live-send");
const recipient = process.env.SMOKE_RECIPIENT ?? "recipient@example.com";

if (!apiKey) throw new Error("API_KEY is required");

function assert(condition, message) {
  if (!condition) throw new Error(`SDK smoke assertion failed: ${message}`);
}

const client = new AgentMailClient({ apiKey, baseUrl, maxRetries: 0, timeoutInSeconds: 20 });
const result = { baseUrl, checks: [] };
function pass(name, details) {
  result.checks.push({ name, ok: true, ...(details ?? {}) });
}

const created = await client.inboxes.create({
  username: "sdk-smoke",
  displayName: "SDK Smoke Agent",
  clientId: "sdk-smoke-agent",
});
assert(created.inboxId?.endsWith("@mail.example.com"), "create inbox returns an inboxId");
pass("inboxes.create", { inboxId: created.inboxId });

const listed = await client.inboxes.list({ limit: 20 });
assert(listed.inboxes.some((inbox) => inbox.inboxId === created.inboxId), "created inbox appears in list");
pass("inboxes.list", { count: listed.count });

const fetched = await client.inboxes.get(created.inboxId);
assert(fetched.email === created.email, "fetched inbox email matches");
pass("inboxes.get", { inboxId: fetched.inboxId });

let outbound;
if (liveSend) {
  outbound = await client.inboxes.messages.send(created.inboxId, {
    to: [recipient],
    subject: "Onflare Mail SDK compatibility smoke",
    text: "This message was sent through the official AgentMail TypeScript SDK compatibility smoke test.",
    attachments: [{
      filename: "sdk-smoke.txt",
      contentType: "text/plain",
      contentDisposition: "attachment",
      content: Buffer.from("AgentMail SDK attachment smoke payload\n", "utf8").toString("base64"),
    }],
  });
  assert(outbound.messageId && outbound.threadId, "send returns messageId and threadId");
  pass("messages.send", { messageId: outbound.messageId, threadId: outbound.threadId });
}

const inboxWithMessages = liveSend ? created.inboxId : "agent-one@mail.example.com";
const messages = await client.inboxes.messages.list(inboxWithMessages, { limit: 10 });
assert(messages.count > 0, "messages.list returns messages");
pass("messages.list", { count: messages.count });

const messageId = liveSend ? outbound.messageId : messages.messages[0].messageId;
const message = await client.inboxes.messages.get(inboxWithMessages, messageId);
assert(message.messageId === messageId, "messages.get returns requested message");
pass("messages.get", { messageId });

const raw = await client.inboxes.messages.getRaw(inboxWithMessages, messageId);
assert(raw.downloadUrl?.startsWith(`${baseUrl}/v0/downloads/raw/`), "raw download URL is present");
assert(raw.size > 100, "raw message size is positive");
pass("messages.getRaw", { size: raw.size, expiresAt: raw.expiresAt });

if (message.attachments?.length) {
  const attachment = await client.inboxes.messages.getAttachment(inboxWithMessages, messageId, message.attachments[0].attachmentId);
  assert(attachment.downloadUrl?.includes("/v0/downloads/attachment/"), "attachment download URL is present");
  pass("messages.getAttachment", { attachmentId: attachment.attachmentId, filename: attachment.filename });
}

const threads = await client.inboxes.threads.list(inboxWithMessages, { limit: 10 });
assert(threads.count > 0, "threads.list returns threads");
pass("threads.list", { count: threads.count });

const thread = await client.inboxes.threads.get(inboxWithMessages, liveSend ? outbound.threadId : threads.threads[0].threadId);
assert(thread.threadId, "threads.get returns requested thread");
pass("threads.get", { threadId: thread.threadId, messageCount: thread.messageCount });

if (liveSend) {
  const sourceMessages = await client.inboxes.messages.list("agent-one@mail.example.com", { limit: 10 });
  const inbound = sourceMessages.messages.find((item) => item.labels?.includes("received"));
  assert(inbound, "an inbound message exists for reply smoke");
  const reply = await client.inboxes.messages.reply("agent-one@mail.example.com", inbound.messageId, {
    text: "This reply was sent through the official AgentMail TypeScript SDK compatibility smoke test.",
  });
  assert(reply.threadId === inbound.threadId, "SDK reply remains in the original thread");
  pass("messages.reply", { messageId: reply.messageId, threadId: reply.threadId });
}

const webhooks = await client.webhooks.list();
assert(Array.isArray(webhooks.webhooks), "webhooks.list returns an array");
pass("webhooks.list", { count: webhooks.count });
if (webhooks.webhooks.length) {
  const webhook = await client.webhooks.get(webhooks.webhooks[0].webhookId);
  assert(webhook.webhookId === webhooks.webhooks[0].webhookId, "webhooks.get returns requested webhook");
  pass("webhooks.get", { webhookId: webhook.webhookId });
}

console.log(JSON.stringify(result, null, 2));
