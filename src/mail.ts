import PostalMime from "postal-mime";

export interface ParsedAttachment {
  filename: string;
  mimeType: string;
  content: Uint8Array;
}

export interface ParsedMail {
  sentAt: string | null;
  subject: string;
  from: string;
  to: string;
  text: string;
  html: string;
  attachments: ParsedAttachment[];
  messageId: string;
}

export async function parseMail(raw: ReadableStream<Uint8Array>, headers: Headers): Promise<ParsedMail> {
  const reader = raw.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const parsed = await new PostalMime().parse(bytes);
  const attachments = (parsed.attachments ?? []).map((attachment) => ({
    filename: attachment.filename || "unnamed-attachment",
    mimeType: attachment.mimeType || "application/octet-stream",
    content: normalizeAttachmentContent(attachment.content),
  }));

  return {
    sentAt: normalizeSentAt(parsed.date || headers.get("date")),
    subject: parsed.subject || "(No subject)",
    from: formatAddresses(parsed.from) || "Unknown sender",
    to: formatAddresses(parsed.to) || "Unknown recipient",
    text: parsed.html ? htmlToText(parsed.html) : parsed.text || "",
    html: parsed.html || "",
    attachments,
    messageId: headers.get("message-id") || parsed.messageId || "",
  };
}

function normalizeSentAt(value: string | undefined | null): string | null {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : new Date(timestamp).toISOString();
}

export function htmlToText(html: string): string {
  return preserveLinkTargets(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function preserveLinkTargets(html: string): string {
  const anchorTags = /<a\b[^>]*>|<\/a\s*>/gi;
  const parts: string[] = [];
  let cursor = 0;
  let anchorStart: { index: number; contentStart: number; attributes: string } | undefined;
  let match: RegExpExecArray | null;

  while ((match = anchorTags.exec(html)) !== null) {
    if (/^<a\b/i.test(match[0])) {
      if (!anchorStart) {
        anchorStart = {
          index: match.index,
          contentStart: anchorTags.lastIndex,
          attributes: match[0].slice(2, -1),
        };
      }
      continue;
    }

    if (!anchorStart) continue;

    const contents = html.slice(anchorStart.contentStart, match.index);
    parts.push(html.slice(cursor, anchorStart.index), formatLink(contents, anchorStart.attributes));
    cursor = anchorTags.lastIndex;
    anchorStart = undefined;
  }

  parts.push(html.slice(cursor));
  return parts.join("");
}

function formatLink(contents: string, attributes: string): string {
  const hrefMatch = attributes.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
  const href = decodeHtmlEntities(hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "").trim();
  if (!href) return contents;

  const label = decodeHtmlEntities(contents.replace(/<[^>]+>/g, "")).trim();
  return label && label !== href ? `${contents} (${href})` : label || href;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function formatAddresses(addresses: unknown): string {
  if (!Array.isArray(addresses)) return formatAddress(addresses);
  return addresses.map(formatAddress).filter(Boolean).join(", ");
}

function formatAddress(address: unknown): string {
  if (typeof address === "string") return address;
  if (!address || typeof address !== "object") return "";

  const record = address as { name?: string; address?: string; group?: unknown[] };
  if (Array.isArray(record.group)) return `${record.name || ""}: ${record.group.map(formatAddress).filter(Boolean).join(", ")}`.trim();
  if (record.name && record.address) return `${record.name} <${record.address}>`;
  return record.address || record.name || "";
}

function normalizeAttachmentContent(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  return new Uint8Array(content);
}

export function chunkText(text: string, maxLength = 3900): string[] {
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf("\n", maxLength);
    if (splitAt < maxLength / 2) splitAt = remaining.lastIndexOf(" ", maxLength);
    if (splitAt < maxLength / 2) splitAt = maxLength;
    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
