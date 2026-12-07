import type { ParsedMail } from "./mail";
import { chunkText } from "./mail";

export interface TelegramConfig {
  botToken: string;
  chatId: string;
  threadId?: string;
  maxAttachmentBytes?: number;
}

export function formatMailForTelegram(mail: ParsedMail): string {
  const attachmentNames = mail.attachments.map((attachment) => attachment.filename).join(", ");
  const details = [
    `From: ${mail.from}`,
    `To: ${mail.to}`,
    `Subject: ${mail.subject}`,
    attachmentNames ? `Attachments: ${attachmentNames}` : "",
  ].filter(Boolean).join("\n");

  const body = mail.text.trim() || "(No readable text body)";
  return `${details}\n\n${body}`;
}

export async function sendMailToTelegram(mail: ParsedMail, config: TelegramConfig): Promise<void> {
  const formatted = formatMailForTelegram(mail);
  const chunks = chunkText(formatted);
  let lastMessageId: number | undefined;

  for (const chunk of chunks) {
    const response = await callTelegram(config, "sendMessage", {
      chat_id: config.chatId,
      text: chunk,
      disable_web_page_preview: true,
      ...(config.threadId ? { message_thread_id: config.threadId } : {}),
    });
    if (response.ok) {
      const payload = await response.json() as { result?: { message_id?: number } };
      lastMessageId = payload.result?.message_id ?? lastMessageId;
    } else {
      throw new Error(await telegramError(response));
    }
  }

  const maxAttachmentBytes = config.maxAttachmentBytes ?? 20 * 1024 * 1024;
  for (const attachment of mail.attachments) {
    if (attachment.content.byteLength > maxAttachmentBytes) {
      await sendAttachmentNotice(config, attachment.filename, "exceeds the Telegram upload limit");
      continue;
    }

    const form = new FormData();
    form.set("chat_id", config.chatId);
    if (config.threadId) form.set("message_thread_id", config.threadId);
    if (lastMessageId) form.set("reply_to_message_id", String(lastMessageId));
    const bytes = new Uint8Array(attachment.content);
    form.set("document", new Blob([bytes], { type: attachment.mimeType }), attachment.filename);

    const response = await fetch(telegramUrl(config.botToken, "sendDocument"), {
      method: "POST",
      body: form,
    });
    if (!response.ok) throw new Error(await telegramError(response));
  }
}

async function sendAttachmentNotice(config: TelegramConfig, filename: string, reason: string): Promise<void> {
  const response = await callTelegram(config, "sendMessage", {
    chat_id: config.chatId,
    text: `Attachment skipped: ${filename} (${reason})`,
    ...(config.threadId ? { message_thread_id: config.threadId } : {}),
  });
  if (!response.ok) throw new Error(await telegramError(response));
}

function telegramUrl(botToken: string, method: string): string {
  return `https://api.telegram.org/bot${botToken}/${method}`;
}

function callTelegram(config: TelegramConfig, method: string, payload: Record<string, unknown>): Promise<Response> {
  return fetch(telegramUrl(config.botToken, method), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function telegramError(response: Response): Promise<string> {
  const body = await response.text();
  return `Telegram API returned ${response.status}: ${body.slice(0, 500)}`;
}
