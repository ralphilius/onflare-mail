import { DurableObject } from "cloudflare:workers";
import PostalMime from "postal-mime";
import type { Attachment as ParsedAttachment } from "postal-mime";
import {
  authenticationResults,
  bodyText,
  extractAddress,
  extractReplyText,
  formatAddress,
  formatAddresses,
  headersObject,
  messageIdOrFallback,
  normalizeSubject,
  parseMessageIds,
  previewText,
  validIsoDate,
} from "./mail-utils";
import { nowIso } from "./utils";

type MessageRow = {
  inbox_id: string;
  message_id: string;
  thread_id: string;
  direction: string;
  status: string;
  labels_json: string;
  timestamp: string;
  from_addr: string;
  reply_to_json: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  subject: string | null;
  preview: string | null;
  text_body: string | null;
  html_body: string | null;
  extracted_text: string | null;
  extracted_html: string | null;
  in_reply_to: string | null;
  references_json: string;
  headers_json: string;
  authentication_results_json: string | null;
  size: number;
  raw_key: string | null;
  created_at: string;
  updated_at: string;
};

type ThreadRow = {
  thread_id: string;
  labels_json: string;
  timestamp: string;
  received_timestamp: string | null;
  sent_timestamp: string | null;
  senders_json: string;
  recipients_json: string;
  subject: string | null;
  preview: string | null;
  attachments_json: string;
  last_message_id: string;
  message_count: number;
  size: number;
  created_at: string;
  updated_at: string;
};

type AttachmentRow = {
  attachment_id: string;
  message_id: string;
  filename: string | null;
  size: number;
  content_type: string | null;
  content_disposition: string | null;
  content_id: string | null;
  r2_key: string;
  created_at: string;
};

type DraftRow = {
  draft_id: string;
  inbox_id: string;
  thread_id: string | null;
  in_reply_to: string | null;
  references_json: string;
  client_id: string | null;
  labels_json: string;
  reply_to_json: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  subject: string | null;
  preview: string | null;
  text_body: string | null;
  html_body: string | null;
  headers_json: string;
  attachments_json: string;
  created_at: string;
  updated_at: string;
};

export type DraftAttachmentInput = OutboundAttachmentInput;

export type DraftInput = {
  draftId: string;
  inboxId: string;
  threadId?: string | undefined;
  inReplyTo?: string | undefined;
  references: string[];
  clientId?: string | undefined;
  labels: string[];
  replyTo: string[];
  to: string[];
  cc: string[];
  bcc: string[];
  subject?: string | undefined;
  text?: string | undefined;
  html?: string | undefined;
  headers: Record<string, string>;
  attachments: DraftAttachmentInput[];
};

export type DraftPatch = {
  replyTo?: string[] | null;
  to?: string[] | null;
  cc?: string[] | null;
  bcc?: string[] | null;
  labels?: string[] | null;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
  headers?: Record<string, string> | null;
  attachments?: DraftAttachmentInput[] | null;
};

type OutboxRow = {
  event_id: string;
  event_type: string;
  payload_json: string;
  status: string;
  created_at: string;
  sent_at: string | null;
};

export type OutboundAttachmentInput = {
  filename: string;
  contentType: string;
  contentDisposition: "inline" | "attachment";
  contentId?: string | undefined;
  content: ArrayBuffer | Uint8Array | string;
};

export type FinalizeOutboundInput = {
  operationId: string;
  inboxId: string;
  providerMessageId: string;
  threadId: string;
  labels: string[];
  timestamp: string;
  from: string;
  replyTo: string[];
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text?: string | undefined;
  html?: string | undefined;
  attachments: OutboundAttachmentInput[];
  inReplyTo?: string | undefined;
  references: string[];
  headers: Record<string, string>;
  raw: string;
};

export type IngestInboundInput = {
  inboxId: string;
  envelopeFrom: string;
  envelopeTo: string;
  rawKey: string;
  rawSize: number;
};


function firstRow<T>(cursor: { toArray(): T[] }): T | null {
  return cursor.toArray()[0] ?? null;
}

function jsonArray(value: string | null): unknown[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function jsonObject(value: string | null): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function stringArray(value: string | null): string[] {
  return jsonArray(value).filter((item): item is string => typeof item === "string");
}

function attachmentSize(content: ArrayBuffer | Uint8Array | string): number {
  if (typeof content === "string") return new TextEncoder().encode(content).byteLength;
  return content instanceof ArrayBuffer ? content.byteLength : content.byteLength;
}

function attachmentBody(content: ArrayBuffer | Uint8Array | string): ArrayBuffer | Uint8Array | string {
  return content;
}

function serializeAttachment(row: AttachmentRow): Record<string, unknown> {
  return {
    attachment_id: row.attachment_id,
    ...(row.filename ? { filename: row.filename } : {}),
    size: row.size,
    ...(row.content_type ? { content_type: row.content_type } : {}),
    ...(row.content_disposition === "inline" || row.content_disposition === "attachment" ? { content_disposition: row.content_disposition } : {}),
    ...(row.content_id ? { content_id: row.content_id } : {}),
  };
}

export class Mailbox extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
  }

  migrate(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS _sql_schema_migrations (
      id INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`);
    const version = this.sql.exec<{ version: number }>("SELECT COALESCE(MAX(id), 0) AS version FROM _sql_schema_migrations").one().version;
    if (version < 1) {
      this.sql.exec(`CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY,
        labels_json TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        received_timestamp TEXT,
        sent_timestamp TEXT,
        senders_json TEXT NOT NULL,
        recipients_json TEXT NOT NULL,
        subject TEXT,
        normalized_subject TEXT,
        preview TEXT,
        attachments_json TEXT NOT NULL,
        last_message_id TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      this.sql.exec(`CREATE TABLE messages (
        message_id TEXT PRIMARY KEY,
        inbox_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        status TEXT NOT NULL,
        labels_json TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        from_addr TEXT NOT NULL,
        reply_to_json TEXT NOT NULL,
        to_json TEXT NOT NULL,
        cc_json TEXT NOT NULL,
        bcc_json TEXT NOT NULL,
        subject TEXT,
        preview TEXT,
        text_body TEXT,
        html_body TEXT,
        extracted_text TEXT,
        extracted_html TEXT,
        in_reply_to TEXT,
        references_json TEXT NOT NULL,
        headers_json TEXT NOT NULL,
        authentication_results_json TEXT,
        size INTEGER NOT NULL,
        raw_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      this.sql.exec("CREATE INDEX idx_messages_thread_timestamp ON messages(thread_id, timestamp)");
      this.sql.exec(`CREATE TABLE message_refs (
        ref_message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL
      )`);
      this.sql.exec(`CREATE TABLE attachments (
        attachment_id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        filename TEXT,
        size INTEGER NOT NULL,
        content_type TEXT,
        content_disposition TEXT,
        content_id TEXT,
        r2_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`);
      this.sql.exec("CREATE INDEX idx_attachments_message ON attachments(message_id)");
      this.sql.exec(`CREATE TABLE outbox_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        sent_at TEXT
      )`);
      this.sql.exec("CREATE INDEX idx_outbox_status_created ON outbox_events(status, created_at)");
      this.sql.exec(`CREATE TABLE outbound_operations (
        operation_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        request_json TEXT NOT NULL,
        thread_id TEXT,
        message_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      this.sql.exec("INSERT INTO _sql_schema_migrations (id, applied_at) VALUES (1, ?)", nowIso());
    }
    if (version < 2) {
      this.sql.exec(`CREATE TABLE drafts (
        draft_id TEXT PRIMARY KEY,
        inbox_id TEXT NOT NULL,
        thread_id TEXT,
        in_reply_to TEXT,
        references_json TEXT NOT NULL,
        client_id TEXT,
        labels_json TEXT NOT NULL,
        reply_to_json TEXT NOT NULL,
        to_json TEXT NOT NULL,
        cc_json TEXT NOT NULL,
        bcc_json TEXT NOT NULL,
        subject TEXT,
        preview TEXT,
        text_body TEXT,
        html_body TEXT,
        headers_json TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      this.sql.exec("CREATE UNIQUE INDEX idx_drafts_inbox_client_id ON drafts(inbox_id, client_id) WHERE client_id IS NOT NULL");
      this.sql.exec("CREATE INDEX idx_drafts_updated ON drafts(updated_at DESC, draft_id DESC)");
      this.sql.exec("INSERT INTO _sql_schema_migrations (id, applied_at) VALUES (2, ?)", nowIso());
    }
  }

  async ingestInbound(input: IngestInboundInput): Promise<{ message: Record<string, unknown>; created: boolean }> {
    const object = await this.env.EMAIL_BUCKET.get(input.rawKey);
    if (!object) throw new Error(`raw object not found: ${input.rawKey}`);
    const raw = await object.arrayBuffer();
    const parsed = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
    const messageId = messageIdOrFallback(parsed.messageId);

    const existing = this.getMessage(messageId);
    if (existing) return { message: existing, created: false };

    const now = nowIso();
    const timestamp = validIsoDate(parsed.date, now);
    const text = parsed.text ?? null;
    const html = parsed.html ?? null;
    const extractedText = extractReplyText(bodyText(parsed));
    const references = parseMessageIds(parsed.references);
    const inReplyTo = parsed.inReplyTo ? messageIdOrFallback(parsed.inReplyTo) : null;
    if (inReplyTo && !references.includes(inReplyTo)) references.push(inReplyTo);

    let threadId: string | null = null;
    for (const reference of [...references].reverse()) {
      const row = firstRow(this.sql.exec<{ thread_id: string }>("SELECT thread_id FROM message_refs WHERE ref_message_id = ?", reference));
      if (row?.thread_id) {
        threadId = row.thread_id;
        break;
      }
    }

    const normalizedSubject = normalizeSubject(parsed.subject);
    if (!threadId && normalizedSubject) {
      const candidates = this.sql.exec<{ thread_id: string; senders_json: string; recipients_json: string }>(
        `SELECT thread_id, senders_json, recipients_json FROM threads
         WHERE normalized_subject = ? ORDER BY timestamp DESC LIMIT 10`,
        normalizedSubject,
      ).toArray();
      const fromAddress = extractAddress(formatAddress(parsed.from) || input.envelopeFrom);
      // Empty extractions must never participate in matching: "" is not an identity,
      // so two garbage-extracted addresses sharing it would merge unrelated messages
      // into one thread.
      const recipients = formatAddresses(parsed.to).concat(formatAddresses(parsed.cc)).map(extractAddress).filter((address) => address.length > 0);
      threadId = candidates.find((candidate) => {
        const senders = stringArray(candidate.senders_json).map(extractAddress).filter((address) => address.length > 0);
        const candidateRecipients = stringArray(candidate.recipients_json).map(extractAddress).filter((address) => address.length > 0);
        return candidateRecipients.includes(fromAddress) || recipients.some((recipient) => senders.includes(recipient));
      })?.thread_id ?? null;
    }

    threadId ??= crypto.randomUUID();

    const attachments: Array<{ row: AttachmentRow; content: ArrayBuffer | Uint8Array | string }> = parsed.attachments.map((attachment: ParsedAttachment) => {
      const attachmentId = crypto.randomUUID();
      const key = `attachments/${encodeURIComponent(input.inboxId)}/${encodeURIComponent(messageId)}/${attachmentId}`;
      return {
        content: attachmentBody(attachment.content),
        row: {
          attachment_id: attachmentId,
          message_id: messageId,
          filename: attachment.filename,
          size: attachmentSize(attachment.content),
          content_type: attachment.mimeType || null,
          content_disposition: attachment.disposition === "inline" ? "inline" : "attachment",
          content_id: attachment.contentId ?? null,
          r2_key: key,
          created_at: now,
        },
      };
    });

    for (const attachment of attachments) {
      await this.env.EMAIL_BUCKET.put(attachment.row.r2_key, attachment.content, {
        httpMetadata: {
          contentType: attachment.row.content_type ?? "application/octet-stream",
          ...(attachment.row.content_disposition && attachment.row.filename ? { contentDisposition: `${attachment.row.content_disposition}; filename="${attachment.row.filename.replaceAll("\"", "")}"` } : {}),
        },
      });
    }

    const from = formatAddress(parsed.from) || input.envelopeFrom;
    const to = formatAddresses(parsed.to);
    const cc = formatAddresses(parsed.cc);
    const bcc = formatAddresses(parsed.bcc);
    const replyTo = formatAddresses(parsed.replyTo);
    const preview = previewText(bodyText(parsed));
    const headers = headersObject(parsed.headers);
    const authResults = authenticationResults(parsed.headers);

    const messageRow: MessageRow = {
      message_id: messageId,
      inbox_id: input.inboxId,
      thread_id: threadId,
      direction: "inbound",
      status: "received",
      labels_json: JSON.stringify(["received"]),
      timestamp,
      from_addr: from,
      reply_to_json: JSON.stringify(replyTo),
      to_json: JSON.stringify(to.length ? to : [input.envelopeTo]),
      cc_json: JSON.stringify(cc),
      bcc_json: JSON.stringify(bcc),
      subject: parsed.subject ?? null,
      preview,
      text_body: text,
      html_body: html,
      extracted_text: extractedText,
      extracted_html: html,
      in_reply_to: inReplyTo,
      references_json: JSON.stringify(references),
      headers_json: JSON.stringify(headers),
      authentication_results_json: Object.keys(authResults).length ? JSON.stringify(authResults) : null,
      size: input.rawSize,
      raw_key: input.rawKey,
      created_at: now,
      updated_at: now,
    };

    this.ctx.storage.transactionSync(() => {
      this.insertMessage(messageRow);
      this.sql.exec("INSERT OR IGNORE INTO message_refs (ref_message_id, thread_id) VALUES (?, ?)", messageId, threadId);
      for (const reference of references) {
        this.sql.exec("INSERT OR IGNORE INTO message_refs (ref_message_id, thread_id) VALUES (?, ?)", reference, threadId);
      }
      for (const attachment of attachments) {
        this.sql.exec(
          `INSERT INTO attachments (
            attachment_id, message_id, filename, size, content_type, content_disposition, content_id, r2_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          attachment.row.attachment_id,
          attachment.row.message_id,
          attachment.row.filename,
          attachment.row.size,
          attachment.row.content_type,
          attachment.row.content_disposition,
          attachment.row.content_id,
          attachment.row.r2_key,
          attachment.row.created_at,
        );
      }
      this.recomputeThread(threadId);
      const serialized = this.serializeMessage(messageRow, attachments.map((item) => item.row));
      const eventId = crypto.randomUUID();
      const event = {
        type: "event",
        event_type: "message.received",
        event_id: eventId,
        message: serialized,
      };
      this.insertOutboxEvent(eventId, "message.received", event, now);
    });

    await this.ctx.storage.setAlarm(Date.now() + 100);
    const message = this.getMessage(messageId);
    if (!message) throw new Error("message missing after ingest");
    return { message, created: true };
  }

  insertMessage(row: MessageRow): void {
    this.sql.exec(
      `INSERT INTO messages (
        message_id, inbox_id, thread_id, direction, status, labels_json, timestamp, from_addr,
        reply_to_json, to_json, cc_json, bcc_json, subject, preview, text_body, html_body,
        extracted_text, extracted_html, in_reply_to, references_json, headers_json,
        authentication_results_json, size, raw_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.message_id,
      row.inbox_id,
      row.thread_id,
      row.direction,
      row.status,
      row.labels_json,
      row.timestamp,
      row.from_addr,
      row.reply_to_json,
      row.to_json,
      row.cc_json,
      row.bcc_json,
      row.subject,
      row.preview,
      row.text_body,
      row.html_body,
      row.extracted_text,
      row.extracted_html,
      row.in_reply_to,
      row.references_json,
      row.headers_json,
      row.authentication_results_json,
      row.size,
      row.raw_key,
      row.created_at,
      row.updated_at,
    );
  }

  insertOutboxEvent(eventId: string, eventType: string, payload: unknown, createdAt: string): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO outbox_events (event_id, event_type, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?)",
      eventId,
      eventType,
      JSON.stringify(payload),
      "pending",
      createdAt,
    );
  }

  recomputeThread(threadId: string): void {
    const messages = this.sql.exec<MessageRow>(
      "SELECT * FROM messages WHERE thread_id = ? ORDER BY timestamp ASC, created_at ASC",
      threadId,
    ).toArray();
    if (!messages.length) return;
    const first = messages[0]!;
    const last = messages[messages.length - 1]!;
    const senders = [...new Set(messages.map((message) => message.from_addr).filter(Boolean))];
    const recipients = [...new Set(messages.flatMap((message) => [
      ...stringArray(message.to_json),
      ...stringArray(message.cc_json),
      ...stringArray(message.bcc_json),
    ]))];
    const labels = [...new Set(messages.flatMap((message) => stringArray(message.labels_json)))];
    const attachments = this.sql.exec<AttachmentRow>(
      `SELECT attachments.* FROM attachments
       JOIN messages ON messages.message_id = attachments.message_id
       WHERE messages.thread_id = ?`,
      threadId,
    ).toArray().map(serializeAttachment);
    const received = [...messages].reverse().find((message) => message.direction === "inbound");
    const sent = [...messages].reverse().find((message) => message.direction === "outbound");
    const size = messages.reduce((sum, message) => sum + message.size, 0);
    const existing = firstRow(this.sql.exec<{ created_at: string }>("SELECT created_at FROM threads WHERE thread_id = ?", threadId));
    this.sql.exec(
      `INSERT INTO threads (
        thread_id, labels_json, timestamp, received_timestamp, sent_timestamp, senders_json,
        recipients_json, subject, normalized_subject, preview, attachments_json, last_message_id,
        message_count, size, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        labels_json = excluded.labels_json,
        timestamp = excluded.timestamp,
        received_timestamp = excluded.received_timestamp,
        sent_timestamp = excluded.sent_timestamp,
        senders_json = excluded.senders_json,
        recipients_json = excluded.recipients_json,
        subject = excluded.subject,
        normalized_subject = excluded.normalized_subject,
        preview = excluded.preview,
        attachments_json = excluded.attachments_json,
        last_message_id = excluded.last_message_id,
        message_count = excluded.message_count,
        size = excluded.size,
        updated_at = excluded.updated_at`,
      threadId,
      JSON.stringify(labels),
      last.timestamp,
      received?.timestamp ?? null,
      sent?.timestamp ?? null,
      JSON.stringify(senders),
      JSON.stringify(recipients),
      first.subject,
      normalizeSubject(first.subject ?? undefined),
      last.preview,
      JSON.stringify(attachments),
      last.message_id,
      messages.length,
      size,
      existing?.created_at ?? first.created_at,
      nowIso(),
    );
  }

  serializeMessage(row: MessageRow, attachmentRows?: AttachmentRow[]): Record<string, unknown> {
    const attachments = (attachmentRows ?? this.sql.exec<AttachmentRow>(
      "SELECT * FROM attachments WHERE message_id = ? ORDER BY created_at ASC, attachment_id ASC",
      row.message_id,
    ).toArray()).map(serializeAttachment);
    return {
      inbox_id: row.inbox_id,
      thread_id: row.thread_id,
      message_id: row.message_id,
      direction: row.direction,
      labels: stringArray(row.labels_json),
      timestamp: row.timestamp,
      from: row.from_addr,
      ...(stringArray(row.reply_to_json).length ? { reply_to: stringArray(row.reply_to_json) } : {}),
      to: stringArray(row.to_json),
      ...(stringArray(row.cc_json).length ? { cc: stringArray(row.cc_json) } : {}),
      ...(stringArray(row.bcc_json).length ? { bcc: stringArray(row.bcc_json) } : {}),
      ...(row.subject ? { subject: row.subject } : {}),
      ...(row.preview ? { preview: row.preview } : {}),
      ...(row.text_body !== null ? { text: row.text_body } : {}),
      ...(row.html_body !== null ? { html: row.html_body } : {}),
      ...(row.extracted_text !== null ? { extracted_text: row.extracted_text } : {}),
      ...(row.extracted_html !== null ? { extracted_html: row.extracted_html } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(row.in_reply_to ? { in_reply_to: row.in_reply_to } : {}),
      ...(stringArray(row.references_json).length ? { references: stringArray(row.references_json) } : {}),
      ...(jsonObject(row.headers_json) ? { headers: jsonObject(row.headers_json) } : {}),
      ...(jsonObject(row.authentication_results_json ?? null) ? { authentication_results: jsonObject(row.authentication_results_json ?? null) } : {}),
      size: row.size,
      updated_at: row.updated_at,
      created_at: row.created_at,
    };
  }

  serializeMessageItem(row: MessageRow): Record<string, unknown> {
    const full = this.serializeMessage(row);
    delete full.text;
    delete full.html;
    delete full.extracted_text;
    delete full.extracted_html;
    return full;
  }


  listMessages(options: { limit?: number | undefined; pageToken?: string | undefined; ascending?: boolean | undefined }): Record<string, unknown> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const offset = Math.max(Number(options.pageToken ?? 0) || 0, 0);
    const direction = options.ascending ? "ASC" : "DESC";
    const rows = this.sql.exec<MessageRow>(
      `SELECT * FROM messages ORDER BY timestamp ${direction}, created_at ${direction}, message_id ${direction} LIMIT ? OFFSET ?`,
      limit + 1,
      offset,
    ).toArray();
    const page = rows.slice(0, limit);
    return {
      count: page.length,
      limit,
      ...(rows.length > limit ? { next_page_token: String(offset + limit) } : {}),
      messages: page.map((row) => this.serializeMessageItem(row)),
    };
  }

  getMessage(messageId: string): Record<string, unknown> | null {
    const row = firstRow(this.sql.exec<MessageRow>("SELECT * FROM messages WHERE message_id = ?", messageId));
    return row ? this.serializeMessage(row) : null;
  }

  searchMessages(options: {
    query?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    subject?: string | undefined;
    dateStart?: string | undefined;
    dateEnd?: string | undefined;
    direction?: string | undefined;
    hasAttachment?: boolean | undefined;
    limit?: number | undefined;
    pageToken?: string | undefined;
    ascending?: boolean | undefined;
  }): Record<string, unknown> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const offset = Math.max(Number(options.pageToken ?? 0) || 0, 0);
    const directionSort = options.ascending ? "ASC" : "DESC";
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    const like = (value: string): string => `%${value.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
    if (typeof options.query === "string" && options.query.trim()) {
      const pattern = like(options.query.trim());
      conditions.push("(subject LIKE ? ESCAPE '\\' OR text_body LIKE ? ESCAPE '\\' OR html_body LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern, pattern);
    }
    if (typeof options.from === "string" && options.from.trim()) {
      conditions.push("from_addr LIKE ? ESCAPE '\\'");
      params.push(like(options.from.trim()));
    }
    if (typeof options.to === "string" && options.to.trim()) {
      const pattern = like(options.to.trim());
      conditions.push("(to_json LIKE ? ESCAPE '\\' OR cc_json LIKE ? ESCAPE '\\' OR bcc_json LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern, pattern);
    }
    if (typeof options.subject === "string" && options.subject.trim()) {
      conditions.push("subject LIKE ? ESCAPE '\\'");
      params.push(like(options.subject.trim()));
    }
    if (typeof options.dateStart === "string" && options.dateStart) {
      conditions.push("timestamp >= ?");
      params.push(options.dateStart);
    }
    if (typeof options.dateEnd === "string" && options.dateEnd) {
      conditions.push("timestamp <= ?");
      params.push(options.dateEnd);
    }
    if (options.direction === "inbound" || options.direction === "outbound") {
      conditions.push("direction = ?");
      params.push(options.direction);
    }
    if (options.hasAttachment === true) {
      conditions.push("EXISTS (SELECT 1 FROM attachments WHERE attachments.message_id = messages.message_id)");
    } else if (options.hasAttachment === false) {
      conditions.push("NOT EXISTS (SELECT 1 FROM attachments WHERE attachments.message_id = messages.message_id)");
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.sql.exec<MessageRow>(
      `SELECT * FROM messages ${where} ORDER BY timestamp ${directionSort}, created_at ${directionSort}, message_id ${directionSort} LIMIT ? OFFSET ?`,
      ...params,
      limit + 1,
      offset,
    ).toArray();
    const page = rows.slice(0, limit);
    return {
      count: page.length,
      limit,
      ...(rows.length > limit ? { next_page_token: String(offset + limit) } : {}),
      messages: page.map((row) => this.serializeMessageItem(row)),
    };
  }


  listThreads(options: { limit?: number | undefined; pageToken?: string | undefined; ascending?: boolean | undefined }): Record<string, unknown> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const offset = Math.max(Number(options.pageToken ?? 0) || 0, 0);
    const direction = options.ascending ? "ASC" : "DESC";
    const rows = this.sql.exec<ThreadRow & { normalized_subject: string | null }>(
      `SELECT * FROM threads ORDER BY timestamp ${direction}, thread_id ${direction} LIMIT ? OFFSET ?`,
      limit + 1,
      offset,
    ).toArray();
    const page = rows.slice(0, limit);
    return {
      count: page.length,
      limit,
      ...(rows.length > limit ? { next_page_token: String(offset + limit) } : {}),
      threads: page.map((row) => this.serializeThread(row, false)),
    };
  }

  getThread(threadId: string, options: { limit?: number | undefined; pageToken?: string | undefined }): Record<string, unknown> | null {
    const row = firstRow(this.sql.exec<ThreadRow & { normalized_subject: string | null }>("SELECT * FROM threads WHERE thread_id = ?", threadId));
    if (!row) return null;
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 100);
    const offset = Math.max(Number(options.pageToken ?? 0) || 0, 0);
    const messages = this.sql.exec<MessageRow>(
      "SELECT * FROM messages WHERE thread_id = ? ORDER BY timestamp ASC, created_at ASC LIMIT ? OFFSET ?",
      threadId,
      limit + 1,
      offset,
    ).toArray();
    const page = messages.slice(0, limit);
    return {
      ...this.serializeThread(row, true),
      count: page.length,
      limit,
      ...(messages.length > limit ? { next_page_token: String(offset + limit) } : {}),
      messages: page.map((message) => this.serializeMessageItem(message)),
    };
  }

  serializeThread(row: ThreadRow & { normalized_subject?: string | null }, full: boolean): Record<string, unknown> {
    const firstMessage = firstRow(this.sql.exec<MessageRow>("SELECT * FROM messages WHERE thread_id = ? ORDER BY timestamp ASC LIMIT 1", row.thread_id));
    return {
      inbox_id: firstMessage?.inbox_id ?? "",
      thread_id: row.thread_id,
      labels: stringArray(row.labels_json),
      timestamp: row.timestamp,
      ...(row.received_timestamp ? { received_timestamp: row.received_timestamp } : {}),
      ...(row.sent_timestamp ? { sent_timestamp: row.sent_timestamp } : {}),
      senders: stringArray(row.senders_json),
      recipients: stringArray(row.recipients_json),
      ...(row.subject ? { subject: row.subject } : {}),
      ...(row.preview ? { preview: row.preview } : {}),
      ...(jsonArray(row.attachments_json).length ? { attachments: jsonArray(row.attachments_json) } : {}),
      last_message_id: row.last_message_id,
      message_count: row.message_count,
      size: row.size,
      updated_at: row.updated_at,
      created_at: row.created_at,
    };
  }

  async finalizeOutbound(input: FinalizeOutboundInput): Promise<Record<string, unknown>> {
    const existing = this.getMessage(input.providerMessageId);
    if (existing) return existing;
    const now = nowIso();
    const rawKey = `raw/outbound/${encodeURIComponent(input.inboxId)}/${encodeURIComponent(input.providerMessageId)}.eml`;
    await this.env.EMAIL_BUCKET.put(rawKey, input.raw, { httpMetadata: { contentType: "message/rfc822" } });

    const attachments: AttachmentRow[] = [];
    for (const attachment of input.attachments) {
      const attachmentId = crypto.randomUUID();
      const r2Key = `attachments/${encodeURIComponent(input.inboxId)}/${encodeURIComponent(input.providerMessageId)}/${attachmentId}`;
      await this.env.EMAIL_BUCKET.put(r2Key, attachment.content, {
        httpMetadata: { contentType: attachment.contentType },
      });
      attachments.push({
        attachment_id: attachmentId,
        message_id: input.providerMessageId,
        filename: attachment.filename,
        size: attachmentSize(attachment.content),
        content_type: attachment.contentType,
        content_disposition: attachment.contentDisposition,
        content_id: attachment.contentId ?? null,
        r2_key: r2Key,
        created_at: now,
      });
    }

    const text = input.text ?? null;
    const html = input.html ?? null;
    const row: MessageRow = {
      message_id: input.providerMessageId,
      inbox_id: input.inboxId,
      thread_id: input.threadId,
      direction: "outbound",
      status: "sent",
      labels_json: JSON.stringify([...new Set(["sent", ...input.labels])]),
      timestamp: input.timestamp,
      from_addr: input.from,
      reply_to_json: JSON.stringify(input.replyTo),
      to_json: JSON.stringify(input.to),
      cc_json: JSON.stringify(input.cc),
      bcc_json: JSON.stringify(input.bcc),
      subject: input.subject,
      preview: previewText(input.text ?? (input.html ? input.html.replace(/<[^>]+>/g, "") : "")),
      text_body: text,
      html_body: html,
      extracted_text: text,
      extracted_html: html,
      in_reply_to: input.inReplyTo ?? null,
      references_json: JSON.stringify(input.references),
      headers_json: JSON.stringify(input.headers),
      authentication_results_json: null,
      size: new TextEncoder().encode(input.raw).byteLength,
      raw_key: rawKey,
      created_at: now,
      updated_at: now,
    };

    this.ctx.storage.transactionSync(() => {
      this.insertMessage(row);
      this.sql.exec("INSERT OR IGNORE INTO message_refs (ref_message_id, thread_id) VALUES (?, ?)", row.message_id, row.thread_id);
      for (const reference of input.references) {
        this.sql.exec("INSERT OR IGNORE INTO message_refs (ref_message_id, thread_id) VALUES (?, ?)", reference, row.thread_id);
      }
      for (const attachment of attachments) {
        this.sql.exec(
          `INSERT INTO attachments (attachment_id, message_id, filename, size, content_type, content_disposition, content_id, r2_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          attachment.attachment_id,
          attachment.message_id,
          attachment.filename,
          attachment.size,
          attachment.content_type,
          attachment.content_disposition,
          attachment.content_id,
          attachment.r2_key,
          attachment.created_at,
        );
      }
      this.recomputeThread(row.thread_id);
      this.sql.exec(
        "UPDATE outbound_operations SET status = 'sent', message_id = ?, updated_at = ? WHERE operation_id = ?",
        row.message_id,
        now,
        input.operationId,
      );
      const eventId = crypto.randomUUID();
      this.insertOutboxEvent(eventId, "message.sent", {
        type: "event",
        event_type: "message.sent",
        event_id: eventId,
        send: {
          inbox_id: input.inboxId,
          thread_id: input.threadId,
          message_id: input.providerMessageId,
          timestamp: input.timestamp,
          recipients: [...input.to, ...input.cc, ...input.bcc].map(extractAddress).filter((address) => address.length > 0),
        },
      }, now);
    });
    await this.ctx.storage.setAlarm(Date.now() + 100);
    const message = this.getMessage(input.providerMessageId);
    if (!message) throw new Error("outbound message missing after finalize");
    return message;
  }

  serializeDraft(row: DraftRow, full: boolean): Record<string, unknown> {
    const attachments = jsonArray(row.attachments_json).map((attachment) => {
      const record = attachment as Record<string, unknown>;
      const { r2_key: _r2Key, ...rest } = record;
      return rest;
    });
    return {
      inbox_id: row.inbox_id,
      draft_id: row.draft_id,
      labels: stringArray(row.labels_json),
      ...(row.client_id ? { client_id: row.client_id } : {}),
      ...(stringArray(row.reply_to_json).length ? { reply_to: stringArray(row.reply_to_json) } : {}),
      ...(stringArray(row.to_json).length ? { to: stringArray(row.to_json) } : {}),
      ...(stringArray(row.cc_json).length ? { cc: stringArray(row.cc_json) } : {}),
      ...(stringArray(row.bcc_json).length ? { bcc: stringArray(row.bcc_json) } : {}),
      ...(row.subject ? { subject: row.subject } : {}),
      ...(row.preview ? { preview: row.preview } : {}),
      ...(full && row.text_body !== null ? { text: row.text_body } : {}),
      ...(full && row.html_body !== null ? { html: row.html_body } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(row.in_reply_to ? { in_reply_to: row.in_reply_to } : {}),
      ...(row.thread_id ? { thread_id: row.thread_id } : {}),
      ...(stringArray(row.references_json).length ? { references: stringArray(row.references_json) } : {}),
      ...(jsonObject(row.headers_json) && Object.keys(jsonObject(row.headers_json) ?? {}).length ? { headers: jsonObject(row.headers_json) } : {}),
      updated_at: row.updated_at,
      created_at: row.created_at,
    };
  }

  draftAttachmentKey(inboxId: string, draftId: string, attachmentId: string): string {
    return `draft-attachments/${encodeURIComponent(inboxId)}/${encodeURIComponent(draftId)}/${attachmentId}`;
  }

  async storeDraftAttachments(inboxId: string, draftId: string, attachments: DraftAttachmentInput[]): Promise<string> {
    const metadata: Record<string, unknown>[] = [];
    const writtenKeys: string[] = [];
    try {
      for (const attachment of attachments) {
        const attachmentId = crypto.randomUUID();
        const r2Key = this.draftAttachmentKey(inboxId, draftId, attachmentId);
        await this.env.EMAIL_BUCKET.put(r2Key, attachmentBody(attachment.content), {
          httpMetadata: { contentType: attachment.contentType },
        });
        writtenKeys.push(r2Key);
        metadata.push({
          attachment_id: attachmentId,
          filename: attachment.filename,
          size: attachmentSize(attachment.content),
          content_type: attachment.contentType,
          content_disposition: attachment.contentDisposition,
          ...(attachment.contentId ? { content_id: attachment.contentId } : {}),
          r2_key: r2Key,
        });
      }
    } catch (error) {
      // A mid-loop failure leaves the objects written so far referenced nowhere;
      // delete them best-effort before propagating.
      if (writtenKeys.length) {
        try {
          await this.env.EMAIL_BUCKET.delete(writtenKeys);
        } catch {
          // Orphaned objects are acceptable garbage.
        }
      }
      throw error;
    }
    return JSON.stringify(metadata);
  }

  async deleteDraftAttachmentObjects(row: DraftRow): Promise<void> {
    const keys = jsonArray(row.attachments_json)
      .map((attachment) => (attachment as Record<string, unknown>).r2_key)
      .filter((key): key is string => typeof key === "string");
    if (keys.length) await this.env.EMAIL_BUCKET.delete(keys);
  }

  async createDraft(input: DraftInput): Promise<Record<string, unknown>> {
    const now = nowIso();
    const attachmentsJson = await this.storeDraftAttachments(input.inboxId, input.draftId, input.attachments);
    const preview = previewText(input.text ?? (input.html ? input.html.replace(/<[^>]+>/g, "") : ""));
    try {
      this.sql.exec(
        `INSERT INTO drafts (draft_id, inbox_id, thread_id, in_reply_to, references_json, client_id, labels_json, reply_to_json, to_json, cc_json, bcc_json, subject, preview, text_body, html_body, headers_json, attachments_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.draftId,
        input.inboxId,
        input.threadId ?? null,
        input.inReplyTo ?? null,
        JSON.stringify(input.references),
        input.clientId ?? null,
        JSON.stringify(input.labels),
        JSON.stringify(input.replyTo),
        JSON.stringify(input.to),
        JSON.stringify(input.cc),
        JSON.stringify(input.bcc),
        input.subject ?? null,
        preview || null,
        input.text ?? null,
        input.html ?? null,
        JSON.stringify(input.headers),
        attachmentsJson,
        now,
        now,
      );
    } catch (error) {
      // A concurrent create with the same client_id can win the race between the caller's
      // lookup and this insert. Treat exactly that constraint violation as idempotency, not error.
      const message = error instanceof Error ? error.message : String(error);
      const clientIdConflict = input.clientId !== undefined
        && message.includes("UNIQUE constraint failed")
        && message.includes("client_id");
      const existing = clientIdConflict
        ? firstRow(this.sql.exec<DraftRow>("SELECT * FROM drafts WHERE inbox_id = ? AND client_id = ?", input.inboxId, input.clientId ?? ""))
        : undefined;
      // Whatever happens next, this attempt's freshly written attachment objects end up
      // referenced nowhere — on conflict recovery the winning request owns the draft, and
      // on any other failure the draft never exists. Best-effort cleanup either way.
      const orphanKeys = jsonArray(attachmentsJson)
        .map((attachment) => (attachment as Record<string, unknown>).r2_key)
        .filter((key): key is string => typeof key === "string");
      if (orphanKeys.length) {
        try {
          await this.env.EMAIL_BUCKET.delete(orphanKeys);
        } catch {
          // Orphaned objects are acceptable garbage.
        }
      }
      if (!clientIdConflict || !existing) throw error;
      return this.serializeDraft(existing, true);
    }
    const row = firstRow(this.sql.exec<DraftRow>("SELECT * FROM drafts WHERE draft_id = ?", input.draftId));
    if (!row) throw new Error("draft missing after create");
    return this.serializeDraft(row, true);
  }

  findDraftByClientId(inboxId: string, clientId: string): Record<string, unknown> | null {
    const row = firstRow(this.sql.exec<DraftRow>("SELECT * FROM drafts WHERE inbox_id = ? AND client_id = ?", inboxId, clientId));
    return row ? this.serializeDraft(row, true) : null;
  }

  getDraft(draftId: string): Record<string, unknown> | null {
    const row = firstRow(this.sql.exec<DraftRow>("SELECT * FROM drafts WHERE draft_id = ?", draftId));
    return row ? this.serializeDraft(row, true) : null;
  }

  listDrafts(options: { limit?: number | undefined; pageToken?: string | undefined }): Record<string, unknown> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    // Keyset pagination over (updated_at, draft_id): editing a draft moves it ahead of the cursor
    // rather than shifting rows across offset page boundaries. Duplicates are impossible, and skips
    // are confined to a not-yet-seen row edited mid-scan jumping ahead of the cursor — versus offset
    // pagination, where one edit shifts arbitrary bystander rows across page boundaries.
    let cursorUpdatedAt: string | null = null;
    let cursorDraftId: string | null = null;
    if (options.pageToken) {
      const separator = options.pageToken.indexOf("|");
    if (separator > 0) {
      // Tokens are opaque server output: anything whose cursor half is not exactly an ISO
      // timestamp is malformed and restarts the scan — matching the lenient offset behavior
      // elsewhere instead of silently truncating at a garbage cursor position.
      const candidateUpdatedAt = options.pageToken.slice(0, separator);
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(candidateUpdatedAt)) {
        cursorUpdatedAt = candidateUpdatedAt;
        cursorDraftId = options.pageToken.slice(separator + 1);
      }
    }
    }
    const rows = (cursorUpdatedAt !== null && cursorDraftId
      ? this.sql.exec<DraftRow>(
        "SELECT * FROM drafts WHERE updated_at < ? OR (updated_at = ? AND draft_id < ?) ORDER BY updated_at DESC, draft_id DESC LIMIT ?",
        cursorUpdatedAt,
        cursorUpdatedAt,
        cursorDraftId,
        limit + 1,
      )
      : this.sql.exec<DraftRow>(
        "SELECT * FROM drafts ORDER BY updated_at DESC, draft_id DESC LIMIT ?",
        limit + 1,
      )).toArray();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      count: page.length,
      limit,
      ...(rows.length > limit && last ? { next_page_token: `${last.updated_at}|${last.draft_id}` } : {}),
      drafts: page.map((row) => this.serializeDraft(row, false)),
    };
  }

  async updateDraft(draftId: string, patch: DraftPatch): Promise<Record<string, unknown> | null> {
    const row = firstRow(this.sql.exec<DraftRow>("SELECT * FROM drafts WHERE draft_id = ?", draftId));
    if (!row) return null;
    const next = {
      replyTo: patch.replyTo === undefined ? stringArray(row.reply_to_json) : patch.replyTo ?? [],
      to: patch.to === undefined ? stringArray(row.to_json) : patch.to ?? [],
      cc: patch.cc === undefined ? stringArray(row.cc_json) : patch.cc ?? [],
      bcc: patch.bcc === undefined ? stringArray(row.bcc_json) : patch.bcc ?? [],
      labels: patch.labels === undefined ? stringArray(row.labels_json) : patch.labels ?? [],
      subject: patch.subject === undefined ? row.subject : patch.subject,
      text: patch.text === undefined ? row.text_body : patch.text,
      html: patch.html === undefined ? row.html_body : patch.html,
      headers: patch.headers === undefined ? (jsonObject(row.headers_json) ?? {}) : patch.headers ?? {},
    };
    let attachmentsJson = row.attachments_json;
    if (patch.attachments !== undefined) {
      // Write-then-update-then-delete: a failure mid-sequence leaves orphaned objects (harmless)
      // rather than a row referencing deleted objects (unusable draft).
      attachmentsJson = await this.storeDraftAttachments(row.inbox_id, draftId, patch.attachments ?? []);
    }
    const preview = previewText(next.text ?? (next.html ? next.html.replace(/<[^>]+>/g, "") : ""));
    this.sql.exec(
      `UPDATE drafts SET labels_json = ?, reply_to_json = ?, to_json = ?, cc_json = ?, bcc_json = ?, subject = ?, preview = ?, text_body = ?, html_body = ?, headers_json = ?, attachments_json = ?, updated_at = ?
       WHERE draft_id = ?`,
      JSON.stringify(next.labels),
      JSON.stringify(next.replyTo),
      JSON.stringify(next.to),
      JSON.stringify(next.cc),
      JSON.stringify(next.bcc),
      next.subject,
      preview || null,
      next.text,
      next.html,
      JSON.stringify(next.headers),
      attachmentsJson,
      nowIso(),
      draftId,
    );
    if (patch.attachments !== undefined) {
      try {
        await this.deleteDraftAttachmentObjects(row);
      } catch {
        // Orphaned objects are acceptable garbage; the draft itself is consistent.
      }
    }
    const updated = firstRow(this.sql.exec<DraftRow>("SELECT * FROM drafts WHERE draft_id = ?", draftId));
    return updated ? this.serializeDraft(updated, true) : null;
  }

  async deleteDraft(draftId: string): Promise<boolean> {
    const row = firstRow(this.sql.exec<DraftRow>("SELECT * FROM drafts WHERE draft_id = ?", draftId));
    if (!row) return false;
    this.sql.exec("DELETE FROM drafts WHERE draft_id = ?", draftId);
    try {
      await this.deleteDraftAttachmentObjects(row);
    } catch {
      // Orphaned objects are acceptable garbage; the draft itself is gone.
    }
    return true;
  }

  async prepareDraftSend(draftId: string): Promise<{
    draft: Record<string, unknown>;
    attachments: DraftAttachmentInput[];
  } | null> {
    const row = firstRow(this.sql.exec<DraftRow>("SELECT * FROM drafts WHERE draft_id = ?", draftId));
    if (!row) return null;
    const attachments: DraftAttachmentInput[] = [];
    for (const item of jsonArray(row.attachments_json)) {
      const metadata = item as Record<string, unknown>;
      const r2Key = typeof metadata.r2_key === "string" ? metadata.r2_key : null;
      if (!r2Key) continue;
      const object = await this.env.EMAIL_BUCKET.get(r2Key);
      if (!object) throw new Error(`draft attachment object missing: ${r2Key}`);
      attachments.push({
        filename: typeof metadata.filename === "string" ? metadata.filename : "attachment",
        contentType: typeof metadata.content_type === "string" ? metadata.content_type : "application/octet-stream",
        contentDisposition: metadata.content_disposition === "inline" ? "inline" : "attachment",
        ...(typeof metadata.content_id === "string" ? { contentId: metadata.content_id } : {}),
        content: await object.arrayBuffer(),
      });
    }
    return { draft: this.serializeDraft(row, true), attachments };
  }

  recordOutboundOperation(operationId: string, request: unknown, threadId: string): void {
    const now = nowIso();
    this.sql.exec(
      "INSERT OR IGNORE INTO outbound_operations (operation_id, status, request_json, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      operationId,
      "sending",
      JSON.stringify(request),
      threadId,
      now,
      now,
    );
  }

  getRawMessage(messageId: string): { message_id: string; raw_key: string; size: number } | null {
    const row = firstRow(this.sql.exec<{ message_id: string; raw_key: string | null; size: number }>(
      "SELECT message_id, raw_key, size FROM messages WHERE message_id = ?",
      messageId,
    ));
    if (!row?.raw_key) return null;
    return { message_id: row.message_id, raw_key: row.raw_key, size: row.size };
  }

  getAttachment(messageId: string, attachmentId: string): Record<string, unknown> | null {
    const row = firstRow(this.sql.exec<AttachmentRow>(
      "SELECT * FROM attachments WHERE message_id = ? AND attachment_id = ?",
      messageId,
      attachmentId,
    ));
    if (!row) return null;
    return { ...serializeAttachment(row), r2_key: row.r2_key };
  }

  async recordDelivery(input: { messageId: string; eventType: string; timestamp: string; recipient?: string | undefined }): Promise<void> {
    const row = firstRow(this.sql.exec<MessageRow>("SELECT * FROM messages WHERE message_id = ?", input.messageId));
    if (!row) return;
    const eventLabel = input.eventType.replace("message.", "");
    const labels = [...new Set([...stringArray(row.labels_json), eventLabel])];
    const now = nowIso();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE messages SET status = ?, labels_json = ?, updated_at = ? WHERE message_id = ?", eventLabel, JSON.stringify(labels), now, input.messageId);
      this.recomputeThread(row.thread_id);
      const eventId = crypto.randomUUID();
      const key = input.eventType === "message.delivered" ? "delivery" : input.eventType === "message.bounced" ? "bounce" : input.eventType === "message.complained" ? "complaint" : "reject";
      this.insertOutboxEvent(eventId, input.eventType, {
        type: "event",
        event_type: input.eventType,
        event_id: eventId,
        [key]: {
          inbox_id: row.inbox_id,
          thread_id: row.thread_id,
          message_id: row.message_id,
          timestamp: input.timestamp,
          recipients: input.recipient ? [input.recipient] : stringArray(row.to_json).map(extractAddress).filter((address) => address.length > 0),
        },
      }, now);
    });
    await this.ctx.storage.setAlarm(Date.now() + 100);
  }

  async alarm(): Promise<void> {
    await this.drainOutbox();
  }

  async drainOutbox(): Promise<void> {
    const rows = this.sql.exec<OutboxRow>(
      "SELECT * FROM outbox_events WHERE status = 'pending' ORDER BY created_at ASC LIMIT 10",
    ).toArray();
    if (!rows.length) return;
    await this.env.EVENT_QUEUE.sendBatch(rows.map((row) => ({
      body: JSON.parse(row.payload_json) as Record<string, unknown>,
      contentType: "json" as const,
    })));
    const sentAt = nowIso();
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) {
        this.sql.exec("UPDATE outbox_events SET status = 'sent', sent_at = ? WHERE event_id = ?", sentAt, row.event_id);
      }
    });
    const remaining = this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_events WHERE status = 'pending'").one().count;
    if (remaining > 0) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }
}
