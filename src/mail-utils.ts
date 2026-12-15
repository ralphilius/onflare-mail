import type { Address, Email } from "postal-mime";
import { addressParser } from "postal-mime";

// A display name can stay bare only when it is a sequence of RFC 5322 atoms separated
// by single spaces. Anything else — angle brackets, quotes, @ signs, commas, control
// characters — must be emitted as a quoted string, or the flattened form becomes
// ambiguous and a later parse can misread the name as the address.
function quoteDisplayName(name: string): string {
  if (/^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~.]+(?: [A-Za-z0-9!#$%&'*+\-/=?^_`{|}~.]+)*$/.test(name)) return name;
  return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function formatAddress(address: Address | undefined): string {
  if (!address) return "";
  if (address.group) return address.group.map((item) => formatAddress(item)).filter(Boolean).join(", ");
  if (!address.address) return "";
  if (address.name) return `${quoteDisplayName(address.name)} <${address.address}>`;
  // A bare address containing structural operators or whitespace must keep its angle
  // brackets: without them a reparse reads `:`/`;`/`,` as top-level group or list
  // operators and the round-trip retargets to a different mailbox. Lenient parsers
  // accept such addresses inside brackets, so brackets are what made them inert.
  if (/[\s,;:"<>]/.test(address.address)) return `<${address.address}>`;
  return address.address;
}

export function formatAddresses(addresses: Address[] | undefined): string[] {
  return (addresses ?? []).flatMap((address) => {
    if (address.group) return address.group.map((item) => formatAddress(item));
    return [formatAddress(address)];
  }).filter(Boolean);
}

// Extracts the first mailbox address with a real RFC 5322 parser rather than a bracket
// regex: naive extraction selects angle brackets inside quoted display names or quoted
// local parts, which lets a crafted inbound header retarget replies. Case is preserved;
// callers comparing addresses lowercase the result themselves.
export function parseFirstAddress(value: string): string {
  if (!value) return "";
  const flatten = (addresses: Address[]): string => {
    for (const address of addresses) {
      if (address.group) {
        const nested = flatten(address.group);
        if (nested) return nested;
      } else if (address.address) {
        return address.address.trim();
      }
    }
    return "";
  };
  // addressParser is total (no throw paths); input that yields no mailbox at all is
  // not an address, so it drops to empty rather than passing garbage through verbatim
  // as a would-be recipient. Derivation filters empties out of recipient lists.
  return flatten(addressParser(value));
}

// Derivation never descends into groups. Bare operator garbage left over in legacy
// rows — `attacker@evil.com:target@thirdparty.com` — parses as group syntax whose
// member is the attacker's retargeting fragment, so any group-nested mailbox is
// poisoned by construction. Legitimate group syntax in real mail is rare, and losing
// its members from reply-all is the safe direction. Top-level mailboxes only.
export function parseFirstTopLevelAddress(value: string): string {
  if (!value) return "";
  for (const entry of addressParser(value)) {
    if (entry.group) continue;
    if (entry.address) return entry.address.trim();
  }
  return "";
}

export function extractAddress(value: string): string {
  return parseFirstAddress(value).toLowerCase();
}

// A deliverable addr-spec can contain structural operators (whitespace, , ; : " < >)
// only inside a quoted-string local part. postal-mime parses leniently, so operator
// characters at the top level of a parsed address prove malformed input that other
// parsers — including the outbound provider's — read differently, a retargeting
// vector when such an address is stored and re-derived a generation later. Quoted
// sections are blanked out before the check so valid quoted local parts survive.
export function isPlausibleAddrSpec(value: string): boolean {
  let residue = "";
  let index = 0;
  while (index < value.length) {
    const char = value[index]!;
    if (char === "\"") {
      index += 1;
      while (index < value.length && value[index] !== "\"") {
        index += value[index] === "\\" ? 2 : 1;
      }
      if (index >= value.length) return false;
      index += 1;
      residue += "Q";
    } else {
      residue += char;
      index += 1;
    }
  }
  return residue.length > 0 && !/[\s,;:"<>]/.test(residue);
}

export function parseMessageIds(value: string | undefined): string[] {
  if (!value) return [];
  const bracketed = [...value.matchAll(/<[^<>\s]+@[^<>\s]+>/g)].map((match) => match[0]);
  if (bracketed.length) return [...new Set(bracketed)];
  return value.split(/\s+/).map((item) => item.trim()).filter((item) => item.includes("@")).map((item) => item.startsWith("<") ? item : `<${item}>`);
}

export function normalizeSubject(subject: string | undefined): string {
  let value = (subject ?? "").trim().toLowerCase();
  for (;;) {
    const next = value.replace(/^(re|fwd?|aw|sv)\s*:\s*/i, "").trim();
    if (next === value) break;
    value = next;
  }
  return value;
}

export function stripHtml(html: string): string {
  return html
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'");
}

export function bodyText(parsed: Email): string {
  return parsed.text ?? (parsed.html ? stripHtml(parsed.html) : "");
}

export function extractReplyText(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (/^On .+ wrote:\s*$/.test(line)) break;
    if (/^-+\s*Original Message\s*-+$/i.test(line.trim())) break;
    if (/^From:\s.+\n?/i.test(line) && kept.length > 0) break;
    if (!line.trimStart().startsWith(">")) kept.push(line);
  }
  return kept.join("\n").trimEnd();
}

export function previewText(text: string, maxLength = 160): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}

export function headersObject(headers: Array<{ key: string; value: string }>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const header of headers) {
    if (header.key === "authentication-results") continue;
    result[header.key] = result[header.key] ? `${result[header.key]}, ${header.value}` : header.value;
  }
  return result;
}

export function authenticationResults(headers: Array<{ key: string; value: string }>): Record<string, string> {
  const value = headers.find((header) => header.key === "authentication-results")?.value;
  if (!value) return {};
  const result: Record<string, string> = {};
  const spf = value.match(/\bspf=(pass|fail|none|neutral|softfail|temperror|permerror)\b/i)?.[1]?.toLowerCase();
  const dkim = value.match(/\bdkim=(pass|fail|none|neutral|softfail|temperror|permerror)\b/i)?.[1]?.toLowerCase();
  const dmarc = value.match(/\bdmarc=(pass|fail|none|neutral|softfail|temperror|permerror)\b/i)?.[1]?.toLowerCase();
  const spfDomain = value.match(/\bsmtp\.mailfrom=([^\s;]+)/i)?.[1];
  const dkimDomain = value.match(/\bheader\.d=([^\s;]+)/i)?.[1];
  const dmarcDomain = value.match(/\bheader\.from=([^\s;]+)/i)?.[1];
  if (spf) result.spf = spf;
  if (dkim) result.dkim = dkim;
  if (dmarc) result.dmarc = dmarc;
  if (spfDomain) result.spf_domain = spfDomain;
  if (dkimDomain) result.dkim_domain = dkimDomain;
  if (dmarcDomain) result.dmarc_domain = dmarcDomain;
  return result;
}

export function messageIdOrFallback(value: string | undefined): string {
  if (value?.includes("@")) return value.startsWith("<") ? value : `<${value}>`;
  return `<${crypto.randomUUID()}@generated.onflare-mail.local>`;
}

export function validIsoDate(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const time = Date.parse(value);
  return Number.isNaN(time) ? fallback : new Date(time).toISOString();
}
