import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const auth = { authorization: "Bearer test-root-key" };

function jsonHeaders(): Record<string, string> {
  return { ...auth, "content-type": "application/json" };
}

async function createInbox(username: string): Promise<string> {
  const response = await SELF.fetch("http://localhost/v0/inboxes", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ username }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as Record<string, unknown>;
  return typeof body.inbox_id === "string" ? body.inbox_id : "";
}

async function post(inboxId: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}${path}`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function patch(inboxId: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}${path}`, {
    method: "PATCH",
    headers: jsonHeaders(),
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function get(inboxId: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}${path}`, { headers: auth });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value : "";
}

function arrayField(body: Record<string, unknown>, key: string): string[] {
  const value = body[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

describe("drafts", () => {
  it("creates, lists, updates, sends, and deletes drafts end to end", async () => {
    const inboxId = await createInbox("drafts-one");

    // Create a plain draft with an attachment.
    const created = await post(inboxId, "/drafts", {
      to: ["person@example.org"],
      cc: ["copy@example.org"],
      subject: "Draft one",
      text: "Draft body for review.",
      labels: ["review"],
      attachments: [{ filename: "note.txt", content_type: "text/plain", content: "aGVsbG8gd29ybGQ=" }],
    });
    expect(created.status).toBe(201);
    const draftId = stringField(created.body, "draft_id");
    expect(draftId).toMatch(/^draft_[a-z0-9]{16}$/);
    expect(stringField(created.body, "text")).toBe("Draft body for review.");
    expect(arrayField(created.body, "to")).toEqual(["person@example.org"]);
    expect(Array.isArray(created.body.attachments)).toBe(true);

    // client_id makes creation idempotent.
    const first = await post(inboxId, "/drafts", { subject: "Idempotent", client_id: "client-draft-1" });
    const second = await post(inboxId, "/drafts", { subject: "Idempotent", client_id: "client-draft-1" });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(stringField(second.body, "draft_id")).toBe(stringField(first.body, "draft_id"));

    // List omits bodies but includes metadata.
    const list = await get(inboxId, "/drafts");
    expect(list.status).toBe(200);
    expect(list.body.count).toBe(2);
    const items = Array.isArray(list.body.drafts) ? list.body.drafts : [];
    const item = items.find((entry) => entry && typeof entry === "object" && "draft_id" in entry && entry.draft_id === draftId);
    expect(item).toBeTruthy();
    if (item && typeof item === "object") {
      expect("text" in item).toBe(false);
      expect(stringField(item as Record<string, unknown>, "subject")).toBe("Draft one");
      expect(stringField(item as Record<string, unknown>, "preview")).toContain("Draft body");
    }

    // Unsupported compat features are explicit.
    const forward = await post(inboxId, "/drafts", { forward_of: "anything" });
    expect(forward.status).toBe(501);
    expect(stringField(forward.body, "code")).toBe("forward_drafts_unsupported");

    // Update merges: subject replaced, cc cleared, text replaced, to preserved.
    const updated = await patch(inboxId, `/drafts/${draftId}`, { subject: "Draft one revised", cc: null, text: "Revised body." });
    expect(updated.status).toBe(200);
    expect(stringField(updated.body, "subject")).toBe("Draft one revised");
    expect("cc" in updated.body).toBe(false);
    expect(arrayField(updated.body, "to")).toEqual(["person@example.org"]);
    expect(stringField(updated.body, "text")).toBe("Revised body.");

    // Immutable creation-time fields are rejected.
    const immutable = await patch(inboxId, `/drafts/${draftId}`, { in_reply_to: "x" });
    expect(immutable.status).toBe(400);
    expect(stringField(immutable.body, "code")).toBe("immutable_draft_field");

    // Send the draft: recipients and content propagate, attachment survives,
    // and the draft is consumed.
    const sent = await post(inboxId, `/drafts/${draftId}/send`, {});
    expect(sent.status).toBe(200);
    const messageId = stringField(sent.body, "message_id");
    expect(messageId.length).toBeGreaterThan(4);
    const gone = await get(inboxId, `/drafts/${draftId}`);
    expect(gone.status).toBe(404);

    const message = await get(inboxId, `/messages/${encodeURIComponent(messageId)}`);
    expect(message.status).toBe(200);
    expect(stringField(message.body, "subject")).toBe("Draft one revised");
    expect(arrayField(message.body, "to")).toEqual(["person@example.org"]);
    expect(stringField(message.body, "text")).toContain("Revised body.");
    const attachments = Array.isArray(message.body.attachments) ? message.body.attachments : [];
    expect(attachments.length).toBe(1);
    const labels = arrayField(message.body, "labels");
    expect(labels).toContain("review");

    // Deleting the remaining idempotent draft works and is then absent.
    const secondId = stringField(second.body, "draft_id");
    const del = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/drafts/${secondId}`, { method: "DELETE", headers: auth });
    expect(del.status).toBe(200);
    const missing = await get(inboxId, `/drafts/${secondId}`);
    expect(missing.status).toBe(404);
  });

  it("derives reply drafts from the referenced message", async () => {
    const inboxId = await createInbox("drafts-two");
    const sentOriginal = await post(inboxId, "/messages/send", {
      to: ["person@example.org"],
      subject: "Original topic",
      text: "First message.",
    });
    expect(sentOriginal.status).toBe(200);
    const originalId = stringField(sentOriginal.body, "message_id");
    const originalThread = stringField(sentOriginal.body, "thread_id");

    const replyDraft = await post(inboxId, "/drafts", {
      in_reply_to: originalId,
      text: "Drafted reply content.",
    });
    expect(replyDraft.status).toBe(201);
    expect(stringField(replyDraft.body, "subject")).toBe("Re: Original topic");
    expect(stringField(replyDraft.body, "thread_id")).toBe(originalThread);
    expect(stringField(replyDraft.body, "in_reply_to")).toBe(originalId);
    expect(arrayField(replyDraft.body, "references")).toContain(originalId);
    // The original message is outbound, so a reply is a follow-up addressed to its recipients, not to the inbox itself.
    expect(arrayField(replyDraft.body, "to")).toEqual(["person@example.org"]);

    // Sending the reply draft threads the outbound message onto the original thread.
    const replyDraftId = stringField(replyDraft.body, "draft_id");
    const sentReply = await post(inboxId, `/drafts/${replyDraftId}/send`, {});
    expect(sentReply.status).toBe(200);
    expect(stringField(sentReply.body, "thread_id")).toBe(originalThread);

    const thread = await get(inboxId, `/threads/${originalThread}`);
    expect(thread.status).toBe(200);
    expect(thread.body.message_count ?? thread.body.count).toBeTruthy();

    // Replying to an inbound message addresses its sender instead.
    const inboundRaw = [
      "From: Sender Person <sender@example.org>",
      `To: ${inboxId}`,
      "Cc: copy@example.org",
      "Subject: Inbound question",
      "Message-ID: <inbound-1@example.org>",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Hello there.",
      "",
    ].join("\r\n");
    const bytes = new TextEncoder().encode(inboundRaw);
    const inboundMessage = {
      from: "sender@example.org",
      to: inboxId,
      headers: new Headers({ "message-id": "<inbound-1@example.org>", subject: "Inbound question" }),
      raw: new Blob([bytes]).stream(),
      rawSize: bytes.byteLength,
      canBeForwarded: false,
      setReject: () => undefined,
      forward: async () => { throw new Error("not implemented"); },
      reply: async () => { throw new Error("not implemented"); },
    } as unknown as ForwardableEmailMessage;
    const ctx = createExecutionContext();
    await worker.email?.(inboundMessage, env, ctx);
    await waitOnExecutionContext(ctx);

    const inboundReply = await post(inboxId, "/drafts", { in_reply_to: "<inbound-1@example.org>", reply_all: true });
    expect(inboundReply.status).toBe(201);
    expect(arrayField(inboundReply.body, "to")).toEqual(["sender@example.org"]);
    // Reply-all copies the original cc recipients but never the inbox itself.
    expect(arrayField(inboundReply.body, "cc")).toEqual(["copy@example.org"]);

    // Replying to a missing message fails.
    const missing = await post(inboxId, "/drafts", { in_reply_to: "<missing@mail.example.com>", text: "x" });
    expect(missing.status).toBe(404);
    expect(stringField(missing.body, "code")).toBe("message_not_found");
  });

  it("requires the inbox to exist", async () => {
    const created = await post("missing%40mail.example.com", "/drafts", { text: "x" });
    expect(created.status).toBe(404);
    expect(stringField(created.body, "code")).toBe("inbox_not_found");
  });
});
