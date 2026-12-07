# mail-proxy

Cloudflare Email Worker that forwards parsed inbound email to a Telegram bot or Telegram group topic.

## Features

- Receives messages through Cloudflare Email Routing
- Parses text, HTML fallback, sender, recipient, subject, and attachments
- Sends long messages in Telegram-safe chunks
- Uploads attachments up to Telegram's 20 MB bot upload limit
- Supports Telegram group topics through `TELEGRAM_THREAD_ID`
- Optionally restricts forwarding by recipient address
- Optionally deduplicates messages with a Cloudflare KV namespace
- Stores the latest email per recipient address in Cloudflare KV
- Provides a token-authenticated endpoint to retrieve the latest email

## Requirements

- A Cloudflare account with Email Routing enabled
- A Telegram bot created through BotFather
- A Telegram chat/group ID
- Node.js 20 or newer

## Setup

```bash
npm install
npx wrangler login
```

Add the Telegram bot to the target group and send it at least one message so Telegram has a chat record. Get the bot token and chat ID from Telegram Bot API responses or a bot such as `@userinfobot`.

For a forum topic, set `TELEGRAM_THREAD_ID` to the numeric topic ID. It is optional for normal groups and private chats.

The Telegram bot token, destination chat ID, and mail API token are read from a Cloudflare KV namespace named `config`. Add these entries in the Cloudflare dashboard's KV data view:

| Key | Value |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Telegram bot token |
| `TELEGRAM_CHAT_ID` | Telegram group or chat ID |
| `MAIL_API_TOKEN` | Mail lookup API authentication token |

Bind the namespace in `wrangler.toml` using the binding name `CONFIG`:

```toml
[[kv_namespaces]]
binding = "CONFIG"
id = "<config-namespace-id>"
```

The Worker reads these values from KV. Restrict access to this namespace in your Cloudflare account.

`TELEGRAM_THREAD_ID` remains an optional Worker secret:

```bash
npx wrangler secret put TELEGRAM_THREAD_ID
```

The API compares token values case-insensitively. Use the `X-API-Token` request header; the `token` header is also accepted.

`ALLOWED_RECIPIENTS` can be an optional comma-separated list. Set it as a Worker variable:

```bash
npx wrangler secret put ALLOWED_RECIPIENTS
```

For example:

```text
hello@example.com,support@example.com
```

Leave it unset to accept every recipient routed to this Worker.

## Optional email deduplication

Create a KV namespace:

```bash
npx wrangler kv namespace create MAIL_DEDUPE
```

Add the returned binding to `wrangler.toml`:

```toml
[[kv_namespaces]]
binding = "MAIL_DEDUPE"
id = "<namespace-id>"
```

Dedupe entries expire after 30 days. If Telegram delivery fails, the entry is removed so a later delivery attempt can retry.

## Latest email storage and lookup

Email data is stored in the configured D1 database `tg-mail-code` through the `MAIL_DB` binding. The table schema is in `migrations/0001_create_emails.sql`. Before deploying the updated Worker, log into Wrangler and apply the remote migration:

```bash
npx wrangler login
npm run db:migrate:remote
```

For local development, create the local D1 table before starting Wrangler:

```bash
npm run db:migrate:local
npm run dev
```

Each message uses its normalized (lowercase) recipient email as the primary key, so a new message replaces the previous one for that address. The lookup endpoint returns structured JSON containing recipient, sender, sent time (`sentAt`), Worker receive time (`receivedAt`), message ID, subject, text body (`text`), HTML body (`html`), and attachment metadata. `sentAt` is parsed from the email Date header and normalized to ISO 8601; it is `null` if the header is missing or invalid. Attachment file contents are not stored in the database.

Existing messages in the old `MAIL_STORE` KV namespace are not copied automatically. New messages are written to D1; the old KV namespace and its contents are left untouched.

Query the latest email with:

```http
GET /api/mail?email=inbox@example.com
X-API-Token: <MAIL_API_TOKEN>
```

The endpoint returns the latest email JSON. Missing or invalid tokens receive `401`, missing mail receives `404`, and invalid email parameters receive `400`. Responses use `Cache-Control: no-store`.

## Deploy

```bash
npm run deploy
```

Then configure Cloudflare Email Routing:

1. Open the domain in the Cloudflare dashboard.
2. Enable Email Routing and configure DNS records if needed.
3. Open **Routing Rules**.
4. Add a catch-all rule or a specific recipient rule.
5. Select **Send to a Worker** and choose `mail-proxy`.

## Development

```bash
npm run db:migrate:local
npm run dev
npm test
npm run typecheck
npm run cf-typegen
```

Telegram secrets and the query token are read only inside the deployed Worker. Email delivery is triggered by Cloudflare Email Routing; the latest-mail API is available as an HTTP route on the Worker.

## Security notes

- Treat HTML as untrusted content. The Worker converts HTML to plain text and does not send raw HTML to Telegram.
- The Telegram Bot API URL contains the bot token, so it should only appear in Wrangler secrets or server-side code.
- Use `ALLOWED_RECIPIENTS` to prevent an incorrectly broad routing rule from becoming an open forwarding proxy.
- Attachment forwarding is size-limited to 20 MB per file.
- Keep the mail query token in Wrangler Secrets and do not commit it to source control.

## Scripts

```text
npm run dev       Run locally with Wrangler
npm run deploy    Deploy to Cloudflare Workers
npm test          Run unit tests
npm run typecheck Check TypeScript types
npm run cf-typegen Generate Worker binding types
```