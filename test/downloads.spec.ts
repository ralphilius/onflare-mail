import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { downloadContentDisposition } from "../src/download-utils";
import { bootstrapAdminSession } from "./admin-test-utils";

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

function expectDownloadSecurityHeaders(response: Response): void {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
}

describe("signed download hardening", () => {
  it("forces safe attachment and raw-message downloads and preserves headers through the admin proxy", async () => {
    const inboxId = await createInbox("download-inline");
    const svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 1 1\"></svg>";
    const send = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/send`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        to: ["person@example.org"],
        subject: "Inline attachment hardening",
        text: "Message with an inline SVG attachment.",
        attachments: [{
          filename: "inline.svg",
          content_type: "image/svg+xml",
          content_disposition: "inline",
          content: btoa(svg),
        }],
      }),
    });
    expect(send.status).toBe(200);
    const sent = await send.json() as { message_id: string };

    const stored = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(sent.message_id)}`, { headers: auth });
    expect(stored.status).toBe(200);
    const message = await stored.json() as { attachments?: Array<{ attachment_id: string; content_disposition?: string }> };
    const attachment = message.attachments?.[0];
    expect(attachment?.content_disposition).toBe("inline");

    const attachmentPath = `/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(sent.message_id)}/attachments/${encodeURIComponent(attachment!.attachment_id)}`;
    const attachmentMetadata = await SELF.fetch(`http://localhost${attachmentPath}`, { headers: auth });
    expect(attachmentMetadata.status).toBe(200);
    const attachmentDownload = await attachmentMetadata.json() as { download_url: string };

    const directAttachment = await SELF.fetch(attachmentDownload.download_url);
    expect(directAttachment.status).toBe(200);
    expect(directAttachment.headers.get("content-disposition")).toBe('attachment; filename="inline.svg"');
    expectDownloadSecurityHeaders(directAttachment);
    expect(await directAttachment.text()).toBe(svg);

    const rawMetadata = await SELF.fetch(`http://localhost/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(sent.message_id)}/raw`, { headers: auth });
    expect(rawMetadata.status).toBe(200);
    const rawDownload = await rawMetadata.json() as { download_url: string };
    expect(rawDownload.download_url.startsWith("http://localhost/")).toBe(true);
    const directRaw = await SELF.fetch(rawDownload.download_url);
    expect(directRaw.status).toBe(200);
    expect(directRaw.headers.get("content-disposition")).toBe('attachment; filename="message.eml"');
    expectDownloadSecurityHeaders(directRaw);

    const adminToken = await bootstrapAdminSession();
    const signedUrl = new URL(attachmentDownload.download_url);
    const proxyPath = signedUrl.pathname.replace(/^\/v0\//, "/admin/api/v0/") + signedUrl.search;
    expect(proxyPath).not.toBe(signedUrl.pathname + signedUrl.search);
    const proxied = await SELF.fetch(`http://localhost${proxyPath}`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(proxied.status).toBe(200);
    expect(proxied.headers.get("content-disposition")).toBe('attachment; filename="inline.svg"');
    expectDownloadSecurityHeaders(proxied);
  });

  it("sanitizes download filenames deterministically", () => {
    expect(downloadContentDisposition("ümlaut-ü.txt", "download.bin")).toBe('attachment; filename="_mlaut-_.txt"');
    expect(downloadContentDisposition("a\n\"b\\c.txt", "download.bin")).toBe('attachment; filename="a__b_c.txt"');
    expect(downloadContentDisposition(undefined, "download.bin")).toBe('attachment; filename="download.bin"');
    expect(downloadContentDisposition("...", "download.bin")).toBe('attachment; filename="download.bin"');
    expect(downloadContentDisposition("a".repeat(150), "download.bin")).toBe(`attachment; filename="${"a".repeat(100)}"`);
  });
});
