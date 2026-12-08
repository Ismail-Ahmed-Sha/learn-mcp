
https://learn-mcp-step-01.msmile.workers.dev/mcp

## What I built

A minimal stateless remote MCP server on Cloudflare Workers at `/mcp`, with two tools: `greet` and `get_time`. There is no auth yet. It is deployed and tested in MCP Inspector, Claude and ChatGPT (screenshots: `claude.png`, `chatgpt.png`). A local script checks 20 concurrent `greet` calls with unique names.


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

Inspector URL (local): `http://127.0.0.1:8787/mcp`. Call `greet` and `get_time`, and try an invalid timezone like `Mars/City` to see the recoverable error.

Deploy:

```bash
npx wrangler login
npm run deploy
```

Then add `https://learn-mcp-step-01.msmile.workers.dev/mcp` as a custom connector in Claude and ChatGPT and call `greet`. No secrets are needed in this step. If I add any later, they go in `.dev.vars` locally and `wrangler secret put` in production, never in git or prompts.


## Reflection

### 1. What I Learned
I learned that `createMcpHandler` should be exported as `{ fetch: handler }`. I also understood that the server creates a new instance for every request, so it works in a stateless way. The Mars/City test showed me that the server does not crash when it gets invalid input. Instead, it returns an error message.

### 2. What Was Difficult and How I Fixed It
When I first ran `wrangler dev`, it failed with a "Class extends value" error. I checked the export and fixed the issue by changing it to `{ fetch: handler }`. After that, it worked.

### 3. What I Want to Learn Next
Next, I want to learn how authentication works and how to connect a database to my MCP server.
