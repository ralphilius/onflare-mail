import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const auth = { authorization: "Bearer test-root-key" };

async function createInbox(username: string): Promise<string> {
  const response = await SELF.fetch("http://localhost/v0/inboxes", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ username }),
  });
  expect(response.status).toBe(200);
  return (await response.json() as { inbox_id: string }).inbox_id;
}

function inboundMessage(raw: string, from: string, to: string): ForwardableEmailMessage {
  const bytes = new TextEncoder().encode(raw);
  const messageId = raw.match(/^Message-ID:\s*(.+)$/im)?.[1]?.trim() ?? "";
  const subject = raw.match(/^Subject:\s*(.+)$/im)?.[1]?.trim() ?? "";
  return {
    from,
    to,
    headers: new Headers({
      "message-id": messageId,
      subject,
      from,
      to,
    }),
    raw: new Blob([bytes]).stream(),
    rawSize: bytes.byteLength,
    canBeForwarded: false,
    setReject: () => undefined,
    forward: async () => { throw new Error("not implemented"); },
    reply: async () => { throw new Error("not implemented"); },
  } as unknown as ForwardableEmailMessage;
}

describe("inbound email ingestion", () => {
  it("stores an inbound message and exposes it through the messages API", async () => {
    const inboxId = await createInbox("inbound-one");
    const raw = [
      "From: Sender Person <sender@example.org>",
      `To: ${inboxId}`,
      "Subject: Hello agent",
      "Message-ID: <hello-1@example.org>",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Hello there, agent.",
      "",
    ].join("\r\n");

    const ctx = createExecutionContext();
    await worker.email?.(inboundMessage(raw, "sender@example.org", inboxId), env, ctx);
    await waitOnExecutionContext(ctx);

    const response = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/messages`, { headers: auth });
    expect(response.status).toBe(200);
    const body = await response.json() as { count: number; messages: Array<Record<string, unknown>> };
    expect(body.count).toBe(1);
    expect(body.messages[0]).toMatchObject({
      inbox_id: inboxId,
      message_id: "<hello-1@example.org>",
      subject: "Hello agent",
      from: "Sender Person <sender@example.org>",
    });
    expect(body.messages[0]?.labels).toContain("received");
    expect(body.messages[0]?.thread_id).toEqual(expect.any(String));

    const get = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/messages/${encodeURIComponent("<hello-1@example.org>")}`, { headers: auth });
    expect(get.status).toBe(200);
    expect((await get.json() as Record<string, unknown>).text).toBe("Hello there, agent.\n");

    const reply = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/messages/${encodeURIComponent("<hello-1@example.org>")}/reply`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ text: "Replying to the sender." }),
    });
    expect(reply.status).toBe(200);
    const replied = await reply.json() as { message_id: string };
    const storedReply = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/messages/${encodeURIComponent(replied.message_id)}`, { headers: auth });
    expect(storedReply.status).toBe(200);
    expect((await storedReply.json() as Record<string, unknown>).to).toEqual(["sender@example.org"]);
  });

  it("decodes percent-encoded message IDs exactly once", async () => {
    const inboxId = await createInbox("inbound-percent");
    const messageId = "<percent%25@example.org>";
    const raw = [
      "From: Sender Person <sender@example.org>",
      `To: ${inboxId}`,
      "Subject: Percent encoded",
      `Message-ID: ${messageId}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Encoded message ID regression.",
      "",
    ].join("\r\n");

    const ctx = createExecutionContext();
    await worker.email?.(inboundMessage(raw, "sender@example.org", inboxId), env, ctx);
    await waitOnExecutionContext(ctx);

    const response = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(messageId)}`, { headers: auth });
    expect(response.status).toBe(200);
    expect((await response.json() as Record<string, unknown>).message_id).toBe(messageId);
  });
});
