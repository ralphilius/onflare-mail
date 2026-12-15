# Onflare Mail

Cloudflare-native programmable email inboxes for AI agents.

## Features

- API-key-authenticated inboxes
- Inbound email through Cloudflare Email Routing
- Outbound email and replies through Cloudflare Email Service
- Message and thread APIs, with sanitized HTML viewing in the control panel
- Drafts: create, update, reply-derived, and send-or-review through the API, MCP, or control panel
- Message search over subject, body, and senders with structured filters
- Signed raw-message and attachment downloads
- Events and signed webhooks, with delivery inspection through `GET /v0/webhooks/:webhook_id/deliveries`
- Browser control panel at `/admin/`
- Remote MCP endpoint
- AgentMail-compatible `/v0` API subset

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ralphilius/onflare-mail)

The button deploys the Worker and all resources. The only required input during setup is the admin bootstrap password: 12–4096 characters, used for one sign-in and immediately replaced, so generate a random throwaway value such as `openssl rand -hex 24`. The internal root API key and download-signing secret are generated automatically per deployment — there is nothing else to configure at launch.

After deployment:

1. Sign in at `https://your-worker.workers.dev/admin/` with the bootstrap password and choose your own password when prompted.
2. Create API keys in the control panel under **API Keys** — they authenticate the `/v0` API and the MCP endpoint.
3. Set `DEPLOYMENT_DOMAIN` to the domain your inboxes receive email at: edit the variable in the Worker settings, or edit `wrangler.jsonc` in your fork and push.
4. Onboard the sending domain at **Compute → Email Service → Email Sending** for outbound mail.
5. For inbound mail, either point the zone's Email Routing catch-all rule at the Worker in the dashboard, or add `"addresses": ["*@yourdomain.com"]` to `wrangler.jsonc` in your fork and push — catch-all entries support apex domains only. The next deploy wires the routing rules automatically.

Manual deployment:

```sh
cp wrangler.jsonc wrangler.local.jsonc
cp deploy-secrets.example deploy-secrets
```

Edit `wrangler.local.jsonc` and fill production values in the ignored `deploy-secrets` file. `ADMIN_INITIAL_PASSWORD` is the only required secret. It must be 12–4096 characters; use a generated random value of at least 32 characters. The first control-panel sign-in requires changing it. The root API key and signing secret auto-generate on first use; set `ROOT_API_KEY` or `INTERNAL_SIGNING_SECRET` explicitly only if you need to pin or migrate them.

One optional variable is not a secret: set `FALLBACK_FORWARD_ADDRESS` (a plain var in `wrangler.local.jsonc` or `.dev.vars` locally) to an email address that should receive inbound mail addressed to unknown or deactivated inboxes. Without it, such mail is rejected with a permanent error.

A required secret cannot be inherited until it has been set at least once. For the first manual deployment — and for the first upgrade deployment of an existing Worker that does not yet have `ADMIN_INITIAL_PASSWORD` — run:

```sh
npx wrangler deploy --config wrangler.local.jsonc --secrets-file deploy-secrets
```

Later deployments can inherit the existing secrets:

```sh
npm run deploy:local
```

An existing untracked `wrangler.local.jsonc` must be updated with the new `assets`, `version_metadata`, and `secrets` blocks from `wrangler.jsonc`; copying the template again is only for new local setups.

Rotating `ADMIN_INITIAL_PASSWORD` is the password-recovery mechanism. Set a new value with `npx wrangler secret put ADMIN_INITIAL_PASSWORD --config wrangler.local.jsonc` or the Cloudflare dashboard; `wrangler secret put` creates and deploys a new Worker version itself. Sign in once with that new secret and immediately choose the replacement panel password. Successful rotation revokes existing panel sessions.

Cloudflare's default deferred Durable Object update can make the newly introduced admin API unavailable for up to five minutes after the first upgrade deployment. Retrying after that window is expected, not a misconfiguration.

Manual deployments can automate inbound routing: add `"addresses": ["*@yourdomain.com"]` to `wrangler.local.jsonc` (replace `yourdomain.com` with your apex domain — catch-all entries do not support subdomains) and `wrangler deploy` will create the Email Routing catch-all rule pointing at the Worker.

## MCP

The Worker exposes a bearer-authenticated Streamable HTTP endpoint at `/mcp`.

Tools cover inboxes, messages, threads, replies, and events.

```sh
claude mcp add --transport http onflare-mail https://your-worker.workers.dev/mcp \
  --header "Authorization: Bearer <api-key>"
```

## Develop

```sh
npm install
cp .dev.vars.example .dev.vars
npm run dev
```

Use a long random value in `.dev.vars`.

Verify:

```sh
npm test
npm run typecheck
```

## AgentMail compatibility

Onflare Mail implements an independent AgentMail-compatible subset. Point the official TypeScript SDK at your deployment:

```ts
import { AgentMailClient } from "agentmail";

const client = new AgentMailClient({
  apiKey: "<api-key>",
  baseUrl: "https://your-worker.workers.dev",
});

const inbox = await client.inboxes.create({ username: "my-agent" });
await client.inboxes.messages.send(inbox.inboxId, {
  to: ["user@example.com"],
  subject: "Hello",
  text: "Sent through Onflare Mail.",
});
```

Verify with the smoke test:

```sh
OPENAGENTMAIL_BASE_URL=https://your-worker.workers.dev API_KEY=... npm run smoke:sdk
```

Add `-- --live-send` for real send and reply checks.

`API_KEY` is any key created in the control panel under **API Keys**.

## Current limits

- Single organization and deployment domain
- No Pods, forward drafts, scheduled send, IMAP/SMTP, or custom customer domains
- No URL-backed attachments
- Cloudflare Free plans restrict outbound recipients to verified addresses

## License

Onflare Source License 1.0. See [LICENSE](LICENSE).
