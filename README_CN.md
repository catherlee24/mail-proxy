# mail-proxy

通过 Cloudflare Email Worker 接收邮件，并转发到 Telegram Bot 或 Telegram 群组话题。

## 功能

- 通过 Cloudflare Email Routing 接收邮件
- 解析纯文本、HTML 回退内容、发件人、收件人、主题和附件
- 将长邮件拆分为符合 Telegram 附件限制的消息块
- 上传不超过 Telegram Bot 上传限制的附件，单文件上限为 20 MB
- 支持通过 `TELEGRAM_THREAD_ID` 转发到 Telegram 群组话题
- 可按收件人地址限制转发范围
- 可使用 Cloudflare KV 命名空间对邮件进行去重
- 按收件邮箱在 Cloudflare KV 保存最新一封邮件
- 通过带 token 的查询接口读取最新邮件

## 环境要求

- 已启用 Email Routing 的 Cloudflare 账户
- 在 BotFather 创建的 Telegram Bot
- Telegram 聊天或群组 ID
- Node.js 20 或更高版本

## 配置

```bash
npm install
npx wrangler login
```

将 Telegram Bot 添加到目标群组，并向群组发送至少一条消息，以便 Telegram 记录聊天信息。可以通过 Telegram Bot API 响应或 `@userinfobot` 等 Bot 获取 Bot Token 和群组 ID。

转发到论坛话题时，将 `TELEGRAM_THREAD_ID` 设置为话题的数字 ID；普通群组和私聊无需设置该值。

Telegram Bot Token、目标群组 ID 和查询 API token 都从 Cloudflare KV 的 `config` 命名空间读取。在 Cloudflare Dashboard 的 KV 数据页面添加以下键值：

| Key | Value |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Telegram Bot Token |
| `TELEGRAM_CHAT_ID` | Telegram 群组或聊天 ID |
| `MAIL_API_TOKEN` | 查询接口认证 token |

将 namespace ID 绑定到 `wrangler.toml`，binding 名称必须为 `CONFIG`：

```toml
[[kv_namespaces]]
binding = "CONFIG"
id = "<config-namespace-id>"
```

Worker 会从 KV 读取这些值。KV 中的配置值应限制 Cloudflare 账号访问权限。

`TELEGRAM_THREAD_ID` 仍可作为可选的 Worker Secret 配置：

```bash
npx wrangler secret put TELEGRAM_THREAD_ID
```

请求头中的 token 按大小写不敏感方式校验；建议使用 `X-API-Token` 请求头，也兼容 `token` 请求头。

`ALLOWED_RECIPIENTS` 是可选的逗号分隔收件人列表，可通过 Secret 设置：

```bash
npx wrangler secret put ALLOWED_RECIPIENTS
```

例如：

```text
hello@example.com,support@example.com
```

未设置该变量时，所有路由到当前 Worker 的收件人都会被接受。

## 可选：邮件去重

创建 KV 命名空间：

```bash
npx wrangler kv namespace create MAIL_DEDUPE
```

将返回的绑定配置添加到 `wrangler.toml`：

```toml
[[kv_namespaces]]
binding = "MAIL_DEDUPE"
id = "<namespace-id>"
```

去重记录保留 30 天。Telegram 发送失败时会删除对应记录，以便后续重试可以再次投递。

## 最新邮件存储与查询

邮件数据已存入配置好的 D1 数据库 `tg-mail-code`，Worker binding 为 `MAIL_DB`。表结构由 `migrations/0001_create_emails.sql` 创建；首次部署新版代码前，先登录 Wrangler 并执行远程 migration：

```bash
npx wrangler login
npm run db:migrate:remote
```

本地开发时使用本地 D1：

```bash
npm run db:migrate:local
npm run dev
```

每封邮件以收件邮箱的小写形式作为主键，同一邮箱的新邮件会覆盖旧邮件。查询接口返回结构化 JSON，包含收件邮箱、发件人、收件人、发信时间 `sentAt`、Worker 接收时间 `receivedAt`、邮件 ID、主题、文本正文 `text`、HTML 正文 `html` 和附件元数据。`sentAt` 来自邮件 Date 头并转换为 ISO 8601 格式；若 Date 头缺失或无效则为 `null`。附件二进制不会存入数据库。

旧 `MAIL_STORE` KV 中的数据不会自动复制到 D1；新邮件会写入 D1。原 KV namespace 中的数据不会被删除。

查询接口：

```http
GET /api/mail?email=inbox@example.com
X-API-Token: <MAIL_API_TOKEN>
```

成功时返回该邮箱最新邮件的 JSON；缺少或错误 token 返回 `401`，未找到邮件返回 `404`，参数无效返回 `400`。响应设置 `Cache-Control: no-store`。查询接口需要部署到 Worker URL 后调用。

## 部署

```bash
npm run deploy
```

然后配置 Cloudflare Email Routing：

1. 在 Cloudflare Dashboard 中打开域名。
2. 启用 Email Routing，并按需配置 DNS 记录。
3. 打开 **Routing Rules**。
4. 添加 Catch-all 规则或指定收件人规则。
5. 选择 **Send to a Worker**，并选择 `mail-proxy`。

## 本地开发

```bash
npm run db:migrate:local
npm run dev
npm test
npm run typecheck
npm run cf-typegen
```

Telegram Secret 和查询 token 只能在已部署的 Worker 运行环境中读取。邮件由 Cloudflare Email Routing 触发；最新邮件查询通过 Worker 的 HTTP 路由提供。

## 安全说明

- HTML 内容应视为不可信内容。Worker 会将 HTML 转换为纯文本，不会向 Telegram 发送原始 HTML。
- Telegram Bot API 地址包含 Bot Token，只能放在 Wrangler Secret 或服务端代码中。
- 使用 `ALLOWED_RECIPIENTS` 限制收件人，避免路由规则过宽导致 Worker 被滥用为开放转发代理。
- 每个附件的转发大小限制为 20 MB。
- 查询 token 应通过 Wrangler Secret 设置，不要提交到代码仓库。

## 命令

```text
npm run dev        使用 Wrangler 本地运行
npm run deploy     部署到 Cloudflare Workers
npm test          运行单元测试
npm run typecheck  检查 TypeScript 类型
npm run cf-typegen 根据绑定生成 Worker 类型
```
