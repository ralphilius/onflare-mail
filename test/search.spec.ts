import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const auth = { authorization: "Bearer test-root-key" };

async function createInbox(username: string): Promise<string> {
  const response = await SELF.fetch("http://localhost/v0/inboxes", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ username }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { inbox_id: string }).inbox_id;
}

async function sendMessage(inboxId: string, body: Record<string, unknown>): Promise<string> {
  const response = await SELF.fetch(`http://localhost/v0/inboxes/${inboxId}/messages/send`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { message_id: string }).message_id;
}

async function search(inboxId: string, params: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const query = new URLSearchParams(params).toString();
  const response = await SELF.fetch(
    `http://localhost/v0/inboxes/${inboxId}/messages/search${query ? `?${query}` : ""}`,
    { headers: auth },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function messageIds(body: Record<string, unknown>): string[] {
  const messages = body.messages;
  if (!Array.isArray(messages)) return [];
  return messages.map((message) => {
    if (message && typeof message === "object" && "message_id" in message && typeof message.message_id === "string") {
      return message.message_id;
    }
    return "";
  });
}

describe("message search", () => {
  it("matches subjects and bodies, filters, paginates, and escapes wildcards", async () => {
    const inboxId = await createInbox("search-one");
    const invoice = await sendMessage(inboxId, {
      to: ["person@example.org"],
      subject: "Invoice 100% complete",
      text: "Here is the final invoice for the quarter.",
    });
    await sendMessage(inboxId, {
      to: ["person@example.org"],
      subject: "Invoice follow-up",
      text: "Ignoring this thread entirely.",
      attachments: [{ filename: "note.txt", content_type: "text/plain", content: "aGVsbG8=" }],
    });
    const underscore = await sendMessage(inboxId, {
      to: ["person@example.org"],
      subject: "a_b exact",
      text: "literal underscore test",
    });

    // Free text matches subject content.
    const bySubject = await search(inboxId, { q: "100% complete" });
    expect(bySubject.status).toBe(200);
    expect(messageIds(bySubject.body)).toEqual([invoice]);

    // Free text matches body content.
    const byBody = await search(inboxId, { q: "final invoice" });
    expect(messageIds(byBody.body)).toEqual([invoice]);

    // LIKE metacharacters are literal: a_b matches only the exact underscore subject.
    const literal = await search(inboxId, { q: "a_b" });
    expect(messageIds(literal.body)).toEqual([underscore]);

    // Structured filters: subject substring.
    const subject = await search(inboxId, { subject: "follow-up" });
    expect(subject.body.count).toBe(1);

    // Direction filter: everything here is outbound.
    const outbound = await search(inboxId, { direction: "outbound" });
    expect(outbound.body.count).toBe(3);
    const inbound = await search(inboxId, { direction: "inbound" });
    expect(inbound.body.count).toBe(0);

    // Attachment filter.
    const withAttachment = await search(inboxId, { has_attachment: "true" });
    expect(withAttachment.body.count).toBe(1);
    const withoutAttachment = await search(inboxId, { has_attachment: "false" });
    expect(withoutAttachment.body.count).toBe(2);

    // Combined filters compose.
    const combined = await search(inboxId, { q: "invoice", has_attachment: "true" });
    expect(combined.body.count).toBe(1);

    // Invalid filters are rejected.
    const badDirection = await search(inboxId, { direction: "sideways" });
    expect(badDirection.status).toBe(400);
    expect(badDirection.body.code).toBe("invalid_direction");
    const badAttachment = await search(inboxId, { has_attachment: "yes" });
    expect(badAttachment.status).toBe(400);

    // Pagination follows the list convention.
    const page1 = await search(inboxId, { direction: "outbound", limit: "2" });
    expect(page1.body.count).toBe(2);
    expect(typeof page1.body.next_page_token).toBe("string");
    const page2 = await search(inboxId, { direction: "outbound", limit: "2", page_token: String(page1.body.next_page_token) });
    expect(page2.body.count).toBe(1);
    expect(page2.body.next_page_token).toBeUndefined();
  });

  it("returns 404 for unknown inboxes", async () => {
    const result = await search("missing%40mail.example.com", { q: "anything" });
    expect(result.status).toBe(404);
    expect(result.body.code).toBe("inbox_not_found");
  });
});
