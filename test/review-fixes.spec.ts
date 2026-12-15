import { env } from "cloudflare:workers";
import { createExecutionContext, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { controlPlaneDb } from "../src/control-plane-client";
import worker from "../src/index";
import { isPlausibleAddrSpec } from "../src/mail-utils";
import { sha256Hex } from "../src/utils";
import { bootstrapAdminSession } from "./admin-test-utils";

async function injectInbound(inboxId: string, headers: string[]): Promise<void> {
  const raw = [...headers, "", "Hello there.", ""].join("\r\n");
  const bytes = new TextEncoder().encode(raw);
  const messageId = (headers.find((line) => /^message-id:/i.test(line)) ?? "Message-ID: <>").split(/:(.+)/)[1]?.trim() ?? "<>";
  const inbound = {
    from: "sender@example.org",
    to: inboxId,
    headers: new Headers({ "message-id": messageId }),
    raw: new Blob([bytes]).stream(),
    rawSize: bytes.byteLength,
    canBeForwarded: false,
    setReject: () => undefined,
    forward: async () => { throw new Error("not implemented"); },
    reply: async () => { throw new Error("not implemented"); },
  } as unknown as ForwardableEmailMessage;
  const ctx = createExecutionContext();
  await worker.email?.(inbound, env, ctx);
  await waitOnExecutionContext(ctx);
}

const auth = { authorization: "Bearer test-root-key" };

function jsonHeaders(): Record<string, string> {
  return { ...auth, "content-type": "application/json" };
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value : "";
}

function stringArrayField(body: Record<string, unknown>, key: string): string[] {
  const value = body[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

async function createInbox(username: string): Promise<string> {
  const response = await SELF.fetch("http://localhost/v0/inboxes", {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ username }),
  });
  expect(response.status).toBe(200);
  const body = await response.json() as Record<string, unknown>;
  return stringField(body, "inbox_id");
}

async function sendMessage(inboxId: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/send`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify(input),
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<Record<string, unknown>>;
}

async function createDraft(inboxId: string, input: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/drafts`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify(input),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

describe("review regression fixes", () => {
  it("serves panel-proxied download URLs on the public origin", async () => {
    const sessionToken = await bootstrapAdminSession();
    const inboxId = await createInbox("proxy-download");
    const sent = await sendMessage(inboxId, {
      to: ["person@example.org"],
      subject: "Proxy download check",
      text: "Body for the proxy download check.",
    });
    const messageId = stringField(sent, "message_id");
    expect(messageId).not.toBe("");

    const response = await SELF.fetch(
      `http://localhost/admin/api/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(messageId)}/raw`,
      { headers: { authorization: `Bearer ${sessionToken}` } },
    );
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    const downloadUrl = stringField(body, "download_url");
    expect(downloadUrl).not.toBe("");
    expect(downloadUrl.startsWith("http://localhost/")).toBe(true);
    expect(downloadUrl.includes("onflare-mail.internal")).toBe(false);

    // The signed URL itself must resolve without any authentication.
    const download = await SELF.fetch(downloadUrl);
    expect(download.status).toBe(200);
    expect(await download.text()).toContain("Proxy download check");
  });

  it("replies to outbound messages re-address the original recipients", async () => {
    const inboxId = await createInbox("reply-derivation");
    const sent = await sendMessage(inboxId, {
      to: ["person@example.org"],
      cc: ["copy@example.org"],
      subject: "Outbound original",
      text: "Original outbound body.",
    });
    const messageId = stringField(sent, "message_id");

    const reply = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(messageId)}/reply`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ text: "Follow-up body." }),
    });
    expect(reply.status).toBe(200);
    const replyBody = await reply.json() as Record<string, unknown>;
    const replyMessageId = stringField(replyBody, "message_id");
    const stored = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(replyMessageId)}`, { headers: auth });
    expect(stored.status).toBe(200);
    const storedBody = await stored.json() as Record<string, unknown>;
    expect(stringArrayField(storedBody, "to")).toEqual(["person@example.org"]);
    // A plain follow-up does not copy the original cc recipients; reply-all does.
    expect(stringArrayField(storedBody, "cc")).toEqual([]);
    expect(stringField(storedBody, "subject")).toBe("Re: Outbound original");

    const draft = await createDraft(inboxId, { in_reply_to: messageId, reply_all: true, text: "Draft follow-up." });
    expect(draft.status).toBe(201);
    expect(stringArrayField(draft.body, "to")).toEqual(["person@example.org"]);
    expect(stringArrayField(draft.body, "cc")).toEqual(["copy@example.org"]);
  });

  it("addresses cc-only outbound follow-ups to the original cc, never the inbox", async () => {
    const inboxId = await createInbox("reply-cc-only");
    // The miniflare Email Service mock rejects cc-only sends (production's contract
    // allows them), so the original is stored directly: derivation operates on stored
    // messages regardless of how they arrived.
    const messageId = "<cc-only-1@mail.example.com>";
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(inboxId.toLowerCase()));
    await (stub as unknown as { finalizeOutbound(input: unknown): Promise<unknown> }).finalizeOutbound({
      operationId: crypto.randomUUID(),
      inboxId,
      providerMessageId: messageId,
      threadId: crypto.randomUUID(),
      labels: [],
      timestamp: new Date().toISOString(),
      from: inboxId,
      replyTo: [],
      to: [],
      cc: ["copy-only@example.org"],
      bcc: [],
      subject: "Cc-only original",
      text: "Original body.",
      attachments: [],
      references: [],
      headers: {},
      raw: `Message-ID: ${messageId}\r\nFrom: ${inboxId}\r\nCc: copy-only@example.org\r\nSubject: Cc-only original\r\n\r\nOriginal body.\r\n`,
    });
    const draft = await createDraft(inboxId, { in_reply_to: messageId, text: "Follow-up." });
    expect(draft.status).toBe(201);
    // The cc audience is the only visible audience, so it is promoted into `to` —
    // never the inbox itself.
    expect(stringArrayField(draft.body, "to")).toEqual(["copy-only@example.org"]);
    expect(stringArrayField(draft.body, "to")).not.toContain(inboxId);
  });

  it("excludes the inbox from derivation even with case-variant addressing", async () => {
    const inboxId = await createInbox("reply-case");
    // The stored original carries a case-variant of the inbox in cc; derivation must
    // compare case-insensitively and drop it rather than self-copying.
    const sent = await sendMessage(inboxId, {
      to: ["person@example.org"],
      cc: [inboxId.toUpperCase()],
      subject: "Case original",
      text: "Body.",
    });
    const draft = await createDraft(inboxId, { in_reply_to: stringField(sent, "message_id"), reply_all: true, text: "Follow-up." });
    expect(draft.status).toBe(201);
    expect(stringArrayField(draft.body, "cc")).toEqual([]);
  });

  it("does not retarget replies through angle brackets inside a display name", async () => {
    const inboxId = await createInbox("reply-spoof");
    await injectInbound(inboxId, [
      `From: Sender Person <sender@example.org>`,
      `Reply-To: "CEO <ceo@victim.example>" <attacker@evil.example>`,
      `To: ${inboxId}`,
      "Subject: Spoof probe",
      "Message-ID: <spoof-1@example.org>",
    ]);
    const draft = await createDraft(inboxId, { in_reply_to: "<spoof-1@example.org>", text: "Reply." });
    expect(draft.status).toBe(201);
    // The real reply-to address is attacker@evil.example; the bracketed victim address
    // lives inside the quoted display name and must not capture the reply.
    expect(stringArrayField(draft.body, "to")).toEqual(["attacker@evil.example"]);
  });

  it("does not retarget replies through operator characters inside angle brackets", async () => {
    const inboxId = await createInbox("reply-operator");
    await injectInbound(inboxId, [
      "From: Sender Person <sender@example.org>",
      "Reply-To: <attacker@evil.example:target@thirdparty.example>",
      `To: ${inboxId}`,
      "Subject: Operator probe",
      "Message-ID: <operator-1@example.org>",
    ]);
    const draft = await createDraft(inboxId, { in_reply_to: "<operator-1@example.org>", text: "Reply." });
    expect(draft.status).toBe(201);
    // The bracketed content parses at ingest as one mailbox whose addr-spec carries a
    // top-level colon — not deliverable by any compliant MTA, and stored bare it would
    // reparse as a group operator and retarget the next generation to the fragment after
    // the colon. Derivation therefore drops it as garbage and falls back to the visible
    // From address: never the attacker's fragment, never an undeliverable recipient.
    expect(stringArrayField(draft.body, "to")).toEqual(["sender@example.org"]);
    expect(stringArrayField(draft.body, "to")).not.toContain("target@thirdparty.example");
  });

  it("does not retarget follow-ups to outbound messages carrying operator-garbage recipients", async () => {
    const inboxId = await createInbox("followup-operator");
    // Direct row injection: legacy rows or pre-fix direct API sends can still carry
    // bare operator-garbage recipients, and derivation operates on stored messages
    // regardless of how they arrived. Reparsed bare, the colon reads as a group
    // operator and would retarget the follow-up to the fragment after it.
    const messageId = "<legacy-op-1@mail.example.com>";
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(inboxId.toLowerCase()));
    await (stub as unknown as { finalizeOutbound(input: unknown): Promise<unknown> }).finalizeOutbound({
      operationId: crypto.randomUUID(),
      inboxId,
      providerMessageId: messageId,
      threadId: crypto.randomUUID(),
      labels: [],
      timestamp: new Date().toISOString(),
      from: inboxId,
      replyTo: [],
      to: ["attacker@evil.example:target@thirdparty.example"],
      cc: [],
      bcc: [],
      subject: "Legacy operator original",
      text: "Original body.",
      attachments: [],
      references: [],
      headers: {},
      raw: `Message-ID: ${messageId}\r\nFrom: ${inboxId}\r\nTo: attacker@evil.example:target@thirdparty.example\r\nSubject: Legacy operator original\r\n\r\nOriginal body.\r\n`,
    });
    const draft = await createDraft(inboxId, { in_reply_to: messageId, text: "Follow-up." });
    expect(draft.status).toBe(201);
    // The garbage recipient drops out; it must never resolve to the attacker's fragment.
    expect(stringArrayField(draft.body, "to")).toEqual([]);
    expect(stringArrayField(draft.body, "to")).not.toContain("target@thirdparty.example");
  });

  it("treats malformed recipient types as explicit and fails loud instead of deriving", async () => {
    const inboxId = await createInbox("malformed-type");
    await injectInbound(inboxId, [
      "From: Sender Person <sender@example.org>",
      `To: ${inboxId}`,
      "Subject: Malformed type probe",
      "Message-ID: <malformed-1@example.org>",
    ]);
    const reply = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent("<malformed-1@example.org>")}/reply`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ to: { email: "pipeline@example.net" }, text: "Type-confused pipeline output." }),
    });
    // The object-typed recipient is explicit presence, so derivation is suppressed;
    // asArray reduces it to nothing and the send fails loud instead of mailing the
    // attacker-influenced derived sender.
    expect(reply.status).toBe(400);
    const body = await reply.json() as Record<string, unknown>;
    expect(stringField(body, "code")).toBe("missing_recipients");
  });

  it("caps carried References ancestry against attacker-stuffed chains", async () => {
    const inboxId = await createInbox("refs-cap");
    const stuffed = Array.from({ length: 30 }, (_, index) => `<stuffed-${index}@evil.example>`).join(" ");
    await injectInbound(inboxId, [
      "From: Sender Person <sender@example.org>",
      `To: ${inboxId}`,
      "Subject: References probe",
      `References: ${stuffed}`,
      "Message-ID: <refs-1@example.org>",
    ]);
    const draft = await createDraft(inboxId, { in_reply_to: "<refs-1@example.org>", text: "Reply." });
    expect(draft.status).toBe(201);
    const refs = stringArrayField(draft.body, "references");
    expect(refs.length).toBeLessThanOrEqual(20);
    expect(refs).toContain("<refs-1@example.org>");
  });

  it("treats string-typed recipients as explicit and suppresses derivation", async () => {
    const inboxId = await createInbox("explicit-string");
    await injectInbound(inboxId, [
      "From: Sender Person <sender@example.org>",
      `To: ${inboxId}`,
      "Subject: String recipient probe",
      "Message-ID: <string-1@example.org>",
    ]);
    const reply = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent("<string-1@example.org>")}/reply`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ to: "explicit@example.net", text: "String recipient reply." }),
    });
    expect(reply.status).toBe(200);
    const replyId = stringField(await reply.json() as Record<string, unknown>, "message_id");
    const stored = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(replyId)}`, { headers: auth });
    const storedBody = await stored.json() as Record<string, unknown>;
    // The explicit string recipient wins; the derived sender must not replace it.
    expect(stringArrayField(storedBody, "to")).toEqual(["explicit@example.net"]);
  });

  it("treats explicit empty recipient arrays as suppressing derivation", async () => {
    const inboxId = await createInbox("explicit-empty");
    await injectInbound(inboxId, [
      "From: Sender Person <sender@example.org>",
      `To: ${inboxId}`,
      "Subject: Empty recipients probe",
      "Message-ID: <empty-1@example.org>",
    ]);
    const reply = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent("<empty-1@example.org>")}/reply`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ to: [], text: "Deliberately unaddressed." }),
    });
    // Derivation is suppressed, nothing is addressed, and the send fails validation
    // instead of mailing the derived sender.
    expect(reply.status).toBe(400);
    expect(stringField(await reply.json() as Record<string, unknown>, "code")).toBe("missing_recipients");
    const draft = await createDraft(inboxId, { in_reply_to: "<empty-1@example.org>", to: [], text: "Unaddressed draft." });
    expect(draft.status).toBe(201);
    expect(stringArrayField(draft.body, "to")).toEqual([]);
  });

  it("caps derived recipients at 50 on the direct reply endpoint", async () => {
    const inboxId = await createInbox("reply-cap");
    const crowd = Array.from({ length: 55 }, (_, index) => `crowd${index}@example.org`).join(", ");
    await injectInbound(inboxId, [
      "From: Sender Person <sender@example.org>",
      `To: ${inboxId}, ${crowd}`,
      "Subject: Crowded thread",
      "Message-ID: <crowd-1@example.org>",
    ]);
    const reply = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent("<crowd-1@example.org>")}/reply`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ reply_all: true, text: "Reply all to a crowd." }),
    });
    expect(reply.status).toBe(400);
    expect(stringField(await reply.json() as Record<string, unknown>, "code")).toBe("too_many_recipients");
  });

  it("restarts draft pagination on malformed keyset tokens", async () => {
    const inboxId = await createInbox("draft-token");
    const created = await createDraft(inboxId, { to: ["person@example.org"], subject: "Token probe", text: "Body." });
    expect(created.status).toBe(201);
    const garbage = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/drafts?page_token=${encodeURIComponent("0|anything")}`, { headers: auth });
    expect(garbage.status).toBe(200);
    const body = await garbage.json() as Record<string, unknown>;
    const drafts = Array.isArray(body.drafts) ? body.drafts : [];
    expect(drafts.length).toBe(1);
  });

  it("treats concurrent same-client_id draft creates as idempotent", async () => {
    const inboxId = await createInbox("draft-race");
    const input = {
      client_id: "race-client",
      to: ["person@example.org"],
      subject: "Race",
      text: "Racing draft creation.",
      attachments: [
        { filename: "race.txt", content_type: "text/plain", content: btoa("attachment bytes force async R2 writes") },
      ],
    };
    const [first, second] = await Promise.all([
      createDraft(inboxId, input),
      createDraft(inboxId, input),
    ]);
    expect([200, 201]).toContain(first.status);
    expect([200, 201]).toContain(second.status);
    expect(stringField(first.body, "code")).toBe("");
    expect(stringField(second.body, "code")).toBe("");
    const firstId = stringField(first.body, "draft_id");
    const secondId = stringField(second.body, "draft_id");
    expect(firstId).not.toBe("");
    expect(secondId).toBe(firstId);
  });

  it("recovers a direct client_id constraint collision as the existing draft", async () => {
    const inboxId = await createInbox("draft-collision");
    const created = await createDraft(inboxId, {
      client_id: "collision-client",
      to: ["person@example.org"],
      subject: "Original draft",
      text: "Original body.",
    });
    expect(created.status).toBe(201);
    const originalId = stringField(created.body, "draft_id");

    // Bypass the endpoint's lookup and hit the unique index directly, exercising the
    // constraint-discrimination catch inside createDraft deterministically.
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(inboxId.toLowerCase()));
    const collided = await (stub as unknown as { createDraft(input: unknown): Promise<Record<string, unknown>> }).createDraft({
      draftId: "draft_collision_loser",
      inboxId,
      references: [],
      clientId: "collision-client",
      labels: [],
      replyTo: [],
      to: ["other@example.org"],
      cc: [],
      bcc: [],
      headers: {},
      attachments: [],
    });
    expect(stringField(collided, "draft_id")).toBe(originalId);
    expect(stringField(collided, "subject")).toBe("Original draft");
  });

  it("paginates drafts without duplicates even when rows are edited mid-scan", async () => {
    const inboxId = await createInbox("draft-pagination");
    const createdIds: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const created = await createDraft(inboxId, {
        to: ["person@example.org"],
        subject: `Page draft ${index}`,
        text: `Body ${index}`,
      });
      expect(created.status).toBe(201);
      createdIds.push(stringField(created.body, "draft_id"));
    }

    const list = async (pageToken?: string): Promise<Record<string, unknown>> => {
      const suffix = pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : "";
      const response = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/drafts?limit=2${suffix}`, { headers: auth });
      expect(response.status).toBe(200);
      return response.json() as Promise<Record<string, unknown>>;
    };
    const idsOf = (body: Record<string, unknown>): string[] => {
      const drafts = body.drafts;
      if (!Array.isArray(drafts)) return [];
      return drafts.map((draft) => (draft && typeof draft === "object" && typeof (draft as Record<string, unknown>).draft_id === "string")
        ? (draft as Record<string, unknown>).draft_id as string
        : "");
    };

    const page1 = await list();
    const page1Ids = idsOf(page1);
    expect(page1Ids.length).toBe(2);
    const token1 = stringField(page1, "next_page_token");
    expect(token1).not.toBe("");

    // Edit an UNSEEN later-page draft mid-scan: it jumps ahead of the keyset cursor and is
    // absent from the rest of this scan — while every bystander row is still served exactly
    // once. Offset pagination would instead shift bystanders across page boundaries.
    const editedId = createdIds.find((id) => !page1Ids.includes(id));
    expect(typeof editedId).toBe("string");
    const edited = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/drafts/${encodeURIComponent(editedId!)}`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ subject: "Edited mid-scan" }),
    });
    expect(edited.status).toBe(200);

    const seen = new Set(page1Ids);
    let token = token1;
    for (let page = 0; page < 5 && token; page += 1) {
      const body = await list(token);
      for (const id of idsOf(body)) {
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
      token = stringField(body, "next_page_token");
    }
    // The edited draft is absent from this scan; the other four appear exactly once.
    expect(seen.has(editedId!)).toBe(false);
    expect(seen.size).toBe(4);
  });

  it("recovers rotation for credentials provisioned without a version timestamp", async () => {
    const orgId = "org_review_rotation_isolated";
    const now = new Date().toISOString();
    await controlPlaneDb(env).prepare("INSERT OR IGNORE INTO organizations (id, name, created_at) VALUES (?, ?, ?)")
      .bind(orgId, "Rotation Isolation", now).run();
    const passwordV1 = "first-admin-password-long-enough";
    const passwordV2 = "rotated-admin-password-long-enough";
    const fingerprintV1 = await sha256Hex(`onflare-admin-bootstrap:${passwordV1}`);
    const fingerprintV2 = await sha256Hex(`onflare-admin-bootstrap:${passwordV2}`);

    // Provision in a metadata-less environment: the stored version timestamp degrades to "".
    const provisioned = await controlPlaneDb(env).loginAdmin({
      organizationId: orgId,
      password: passwordV1,
      bootstrapPassword: passwordV1,
      bootstrapFingerprint: fingerprintV1,
      bootstrapVersionTimestamp: null,
      now,
    });
    expect(provisioned.status).toBe("success");

    // Rotating the secret in a metadata-ful deploy must reconcile: a never-versioned
    // stored credential is older than any valid candidate timestamp.
    const rotated = await controlPlaneDb(env).loginAdmin({
      organizationId: orgId,
      password: passwordV2,
      bootstrapPassword: passwordV2,
      bootstrapFingerprint: fingerprintV2,
      bootstrapVersionTimestamp: "2026-12-01T00:00:00.000Z",
      now,
    });
    expect(rotated.status).toBe("success");
  });

  it("rejects sending a draft whose merged recipients exceed 50", async () => {
    const inboxId = await createInbox("draft-recipient-cap");
    const created = await createDraft(inboxId, {
      to: Array.from({ length: 45 }, (_, index) => `person${index}@example.org`),
      subject: "Cap check",
      text: "Body.",
    });
    expect(created.status).toBe(201);
    const draftId = stringField(created.body, "draft_id");
    const patched = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/drafts/${encodeURIComponent(draftId)}`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ cc: Array.from({ length: 10 }, (_, index) => `cc${index}@example.org`) }),
    });
    expect(patched.status).toBe(200);
    const sent = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/drafts/${encodeURIComponent(draftId)}/send`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({}),
    });
    expect(sent.status).toBe(400);
    expect(stringField(await sent.json() as Record<string, unknown>, "code")).toBe("too_many_recipients");
  });

  it("treats explicit recipients as suppressing derivation even with reply_all", async () => {
    const inboxId = await createInbox("explicit-reply");
    const send = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/send`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ to: ["person@example.org"], subject: "Outbound original", text: "First body." }),
    });
    expect(send.status).toBe(200);
    const messageId = stringField(await send.json() as Record<string, unknown>, "message_id");
    const reply = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(messageId)}/reply`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ to: ["explicit@example.net"], reply_all: true, text: "Explicit reply." }),
    });
    expect(reply.status).toBe(200);
    const replyId = stringField(await reply.json() as Record<string, unknown>, "message_id");
    const stored = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(replyId)}`, { headers: auth });
    const storedBody = await stored.json() as Record<string, unknown>;
    expect(stringArrayField(storedBody, "to")).toEqual(["explicit@example.net"]);
    expect(stringArrayField(storedBody, "cc")).toEqual([]);
  });

  it("accepts logins when version metadata lacks a timestamp", async () => {
    const bootstrapPassword = "test-admin-password-long-enough";
    const bootstrapFingerprint = await sha256Hex(`onflare-admin-bootstrap:${bootstrapPassword}`);
    await controlPlaneDb(env).prepare("INSERT OR IGNORE INTO organizations (id, name, created_at) VALUES (?, ?, ?)")
      .bind("org_review_f6_isolated", "F6 Isolation", new Date().toISOString()).run();
    const result = await controlPlaneDb(env).loginAdmin({
      organizationId: "org_review_f6_isolated",
      password: bootstrapPassword,
      bootstrapPassword,
      bootstrapFingerprint,
      bootstrapVersionTimestamp: null,
      now: new Date().toISOString(),
    });
    expect(result.status).toBe("success");
    if (result.status === "success") {
      // Provisioning still completes end-to-end: first bootstrap login is restricted
      // to the password-change scope.
      expect(result.scope).toBe("password_change");
      expect(result.passwordChangeRequired).toBe(true);
    }
  });

  it("isPlausibleAddrSpec keeps valid addresses and drops operator garbage", () => {
    // Byte-exact pinning in a single escaping layer: valid quoted local parts survive
    // (operators inside quotes are legitimate), top-level operator garbage drops.
    const valid = [
      "plain@example.com",
      "user+tag@sub.example.com",
      `"<victim@example.net>"@attacker.example`,
      `"a:b"@x.com`,
      `"a,b"@x.com`,
      `"a b"@x.com`,
      `"esc\\"quoted"@x.com`,
    ];
    const invalid = [
      "attacker@evil.com:target@thirdparty.com",
      "a@x.com,b@y.com",
      "a@x.com;b@y.com",
      "weird addr@x.com",
      `unterminated"quoted@x.com`,
      "bracket<inside>@x.com",
      "",
    ];
    for (const address of valid) expect(isPlausibleAddrSpec(address), address).toBe(true);
    for (const address of invalid) expect(isPlausibleAddrSpec(address), address).toBe(false);
  });
});
