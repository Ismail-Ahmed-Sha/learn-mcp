[https://learn-mcp-step-01.msmile.workers.dev/mcp]

## What I built

A minimal stateless remote MCP server on Cloudflare Workers at `/mcp`, with `greet` and `get_time`; no auth yet. The `greet` test checks 20 concurrent calls with unique names. Local testing has passed; deployment has not been performed.

## Choices

- TypeScript + `agents/mcp/server` `createMcpHandler`, MCP SDK v2 `@modelcontextprotocol/server`, Zod 4; no `@modelcontextprotocol/sdk`, `McpAgent`, session state or module-level request data.
- Fresh `McpServer` + registered tools per request; clear read-only annotations and schemas; `greet` returns a greeting; `get_time` accepts optional IANA `timezone` and returns current date/time; invalid timezone returns recoverable `isError`.
- Worker `learn-mcp-step-01`; `/mcp`; no secrets.

## How to run/test/deploy

```bash
cd step-01-hello-world
npm install
npm run typecheck
npx wrangler dev
```

In another terminal, with local `http://127.0.0.1:8787/mcp` running:

```bash
node scripts/test-greet-concurrency.mjs
npx @modelcontextprotocol/inspector
```

Inspector URL: `http://127.0.0.1:8787/mcp`; call `greet`, `get_time`. Fill `[live-mcp-url]` after deployment.

Deploy only when explicitly approved (not run here): `npx wrangler login`, `npm run deploy`, then test the public `/mcp` URL in Claude + ChatGPT. Screenshots `claude.png`, `chatgpt.png`; tag `step-01-done`; you commit/push. Secrets are not required; if any are added, keep them in `.dev.vars` / `wrangler secret put`, never in git or prompts.

## Reflection

### 1. What I Learned
I learned that `createMcpHandler` should be exported as `{ fetch: handler }`. I also understood that the server creates a new instance for every request, so it works in a stateless way.

### 2. What Was Difficult and How I Fixed It
When I first ran `wrangler dev`, it failed with a "Class extends value" error. I checked the export and fixed the issue by changing it to `{ fetch: handler }`. After that, it worked.

### 3. What I Want to Learn Next
Next, I want to learn how authentication works and how to connect a database to my MCP server.
