import { parseMail } from "./mail";
import { sendMailToTelegram } from "./telegram";

interface Env {
  CONFIG?: KVNamespace;
  TELEGRAM_THREAD_ID?: string;
  ALLOWED_RECIPIENTS?: string;
  MAIL_DB?: D1Database;
  MAIL_DEDUPE?: KVNamespace;
}

interface ForwardableEmailMessage {
  from: string;
  to: string;
  headers: Headers;
  raw: ReadableStream<Uint8Array>;
  setReject(reason: string): void;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleMailLookup(request, env);
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    const allowedRecipients = env.ALLOWED_RECIPIENTS
      ?.split(",")
      .map((recipient) => recipient.trim().toLowerCase())
      .filter(Boolean) ?? [];

    if (allowedRecipients.length > 0 && !allowedRecipients.includes(message.to.trim().toLowerCase())) {
      message.setReject(`Recipient ${message.to} is not allowed`);
      return;
    }

    if (!env.MAIL_DB) {
      throw new Error("MAIL_DB D1 binding is required");
    }

    if (!env.CONFIG) {
      throw new Error("CONFIG KV binding is required");
    }

    const [botToken, chatId] = await Promise.all([
      env.CONFIG.get("TELEGRAM_BOT_TOKEN"),
      env.CONFIG.get("TELEGRAM_CHAT_ID"),
    ]);
    if (!botToken || !chatId) {
      throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set in CONFIG KV");
    }

    const mail = await parseMail(message.raw, message.headers);
    const emailAddress = normalizeEmail(message.to);
    const receivedAt = new Date().toISOString();
    const attachments = mail.attachments.map(({ filename, mimeType, content }) => ({
        filename,
        mimeType,
        size: content.byteLength,
    }));
    await env.MAIL_DB.prepare(`
      INSERT INTO emails (
        email, received_at, sent_at, message_id, subject, sender, recipient,
        text_body, html_body, attachments_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(email) DO UPDATE SET
        received_at = excluded.received_at,
        sent_at = excluded.sent_at,
        message_id = excluded.message_id,
        subject = excluded.subject,
        sender = excluded.sender,
        recipient = excluded.recipient,
        text_body = excluded.text_body,
        html_body = excluded.html_body,
        attachments_json = excluded.attachments_json
    `).bind(
      emailAddress,
      receivedAt,
      mail.sentAt,
      mail.messageId,
      mail.subject,
      mail.from,
      mail.to,
      mail.text,
      mail.html,
      JSON.stringify(attachments),
    ).run();

    if (env.MAIL_DEDUPE && mail.messageId) {
      const dedupeKey = await makeDedupeKey(mail.messageId, message.from, message.to);
      const duplicate = await env.MAIL_DEDUPE.get(dedupeKey);
      if (duplicate) return;
      await env.MAIL_DEDUPE.put(dedupeKey, "1", { expirationTtl: 60 * 60 * 24 * 30 });
    }

    try {
      await sendMailToTelegram(mail, {
        botToken,
        chatId,
        threadId: env.TELEGRAM_THREAD_ID,
      });
    } catch (error) {
      console.error("Failed to forward email", error);
      if (env.MAIL_DEDUPE && mail.messageId) {
        const dedupeKey = await makeDedupeKey(mail.messageId, message.from, message.to);
        ctx.waitUntil(env.MAIL_DEDUPE.delete(dedupeKey));
      }
      throw error;
    }
  },
};

async function handleMailLookup(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/mail") return new Response("Not found", { status: 404 });
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
  }

  if (!env.CONFIG || !env.MAIL_DB) {
    return Response.json({ error: "Mail lookup is not configured" }, { status: 503 });
  }

  const expectedToken = await env.CONFIG.get("MAIL_API_TOKEN");
  if (!expectedToken) {
    return Response.json({ error: "Mail lookup is not configured" }, { status: 503 });
  }

  const suppliedToken = request.headers.get("X-API-Token") ?? request.headers.get("token") ?? "";
  if (!tokensMatch(suppliedToken, expectedToken)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const emailAddress = normalizeEmail(url.searchParams.get("email") ?? "");
  if (!/^[^\s@]+@[^\s@]+$/.test(emailAddress)) {
    return Response.json({ error: "A valid email query parameter is required" }, { status: 400 });
  }

  const row = await env.MAIL_DB.prepare(`
    SELECT email, received_at, sent_at, message_id, subject, sender, recipient,
           text_body, html_body, attachments_json
    FROM emails
    WHERE email = ?
  `).bind(emailAddress).first<EmailRow>();
  if (!row) return Response.json({ error: "Mail not found" }, { status: 404 });

  const mail = {
    email: row.email,
    receivedAt: row.received_at,
    sentAt: row.sent_at,
    messageId: row.message_id,
    subject: row.subject,
    from: row.sender,
    to: row.recipient,
    text: row.text_body,
    html: row.html_body,
    attachments: JSON.parse(row.attachments_json),
  };

  return Response.json(mail, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

interface EmailRow {
  email: string;
  received_at: string;
  sent_at: string | null;
  message_id: string;
  subject: string;
  sender: string;
  recipient: string;
  text_body: string;
  html_body: string;
  attachments_json: string;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function tokensMatch(suppliedToken: string, expectedToken: string): boolean {
  const supplied = suppliedToken.toLowerCase();
  const expected = expectedToken.toLowerCase();
  if (supplied.length !== expected.length) return false;

  let difference = 0;
  for (let index = 0; index < supplied.length; index += 1) {
    difference |= supplied.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

async function makeDedupeKey(messageId: string, from: string, to: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${messageId}|${from}|${to}`));
  return `mail:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
