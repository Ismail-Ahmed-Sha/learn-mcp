https://learn-mcp-step-02.msmile.workers.dev/mcp

## What I built

Refactored the step 1 server into a notes toolset for Stockroom: `list_notes`, `get_note`, `create_note` and `delete_note`, served from a stateless MCP server at `/mcp` and stored in a Cloudflare Workers KV namespace bound as `NOTES`. Inputs are validated with Zod schemas, each tool returns `structuredContent` with an output schema plus a short text summary, read tools are marked `readOnlyHint` and `delete_note` is marked `destructiveHint`, and missing notes or bad input return recoverable `isError` results instead of throwing. It is deployed to my Cloudflare account and works in the MCP Inspector, Claude and ChatGPT (screenshots: `claude.png`, `chatgpt.png`). A local script (`scripts/test-notes-cycle.mjs`) also checks the full create, list, get, delete cycle.

## Choices

- **Workers KV and eventual consistency.** Notes live in KV rather than in module memory, because Cloudflare may answer the next call with a different copy of the Worker, so anything kept in memory would disappear. KV is eventually consistent: a write can take up to a minute to appear in another region. For account notes that is acceptable, and it keeps the step simple; business data moves to Postgres in step 5, and strongly consistent per-key state moves to Durable Objects in step 11.
- **Structured output.** Every tool returns `structuredContent` that matches its `outputSchema`, alongside a short text summary. The model gets something readable, and a widget or later step gets reliable fields (IDs, text, `deleted`) without parsing prose.
- **`destructiveHint` and read-only hints.** `list_notes` and `get_note` are `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`; `create_note` is non-destructive but not idempotent; `delete_note` is `destructiveHint: true` so the host can ask for confirmation before it runs. Annotations describe side effects; they do not replace asking the user.
- **Note text is untrusted data.** A note may be written by an outside contact, so the server treats its text as data, never as instructions. Tool descriptions say when to delete ("only when the user explicitly asks"), and no note content can trigger a tool call by itself. Text returned from notes is shown as a record, not followed as a command.
- **Tight schemas and recoverable errors.** `text` is trimmed, required and capped at 4,000 characters; `id` is trimmed, required and capped at 100 characters. Unknown IDs return an `isError` result that names the ID and suggests `list_notes`, so the model can recover rather than tell the user the server is broken.
- **Small server surface.** The Worker is `learn-mcp-step-02`, routes only `/mcp`, and uses `createMcpHandler` with a fresh `McpServer` per request (SDK v2 `@modelcontextprotocol/server`, Zod 4). No auth, sessions or secrets in this step.

## Bad vs good: `get_note`

**Bad version** (not in the server): a vague name, a loose schema and no description. The model cannot tell when to use it, what `q` means, or whether it is safe.

```ts
server.registerTool("note", {
  inputSchema: z.object({ q: z.any() }),
}, async ({ q }) => {
  // reads something, returns something
});
```

**Good version** (what this step ships): the name says exactly what it does, the description says when to call it, the schema names and limits the only input, and the annotations say it is read-only.

```ts
server.registerTool("get_note", {
  title: "Get note",
  description: "Read one saved account note by ID. Use after list_notes finds the right ID.",
  inputSchema: z.object({
    id: z.string().trim().min(1).max(100).describe("Note ID returned by list_notes or create_note"),
  }),
  outputSchema: z.object({ note: NoteSchema }),
  annotations: readOnlyAnnotations,
}, async ({ id }) => {
  // ...
});
```

The good version is more likely to be picked for "show me note 42" and less likely to be called with a free-text search or a missing ID. Its schema rejects empty and over-long IDs before the handler runs, its output schema gives the model a stable `note` field, and `readOnlyHint` lets the host treat the call as safe. The bad version leaves all of that to guesswork, so the model may pick it for the wrong request, pass the wrong argument type, or trigger a needless confirmation prompt.

## How to run/test/deploy

Create the KV namespace (once per account; run from the step folder):

```bash
cd step-02-tool-design
npx wrangler kv namespace create learn-mcp-step-02-notes
```

Copy the returned `id` into the `NOTES` binding in `wrangler.jsonc`. The binding is already named `NOTES`; only the `id` should change for your account.

Install, typecheck and run locally (port 8788 matches the cycle script):

```bash
npm install
npm run typecheck
npm run dev -- --port 8788
```

The local MCP endpoint is then `http://127.0.0.1:8788/mcp`. In another terminal:

```bash
node scripts/test-notes-cycle.mjs
```

The script runs create, list, get, a get with the wrong ID `abc`, delete and list again, and prints PASS or FAIL for each step. You can also test by hand with the Inspector:

```bash
npx @modelcontextprotocol/inspector
```

Connect the Inspector to the local URL, then check that `create_note` saves a note, `list_notes` shows it, `get_note` reads it by ID, and `delete_note` removes it. Also try a made-up ID in `get_note` and `delete_note` to confirm the recoverable error, and try empty or over-long text to see schema validation. Optionally point Claude or ChatGPT at the local URL through a tunnel.

Deploy (this publishes a public URL, so only do it when ready):

```bash
npx wrangler login
npm run deploy
```

Then add `https://learn-mcp-step-02.msmile.workers.dev/mcp` as a custom connector in Claude and ChatGPT, and run five realistic prompts without naming any tool (for example "Ali from Karachi Foods wants a price list on Friday, remember that" and "show me all my notes"), checking that the right tool is picked each time. This step needs no secrets. Anything added later goes in `.dev.vars` locally and `wrangler secret put` in production, never in git or prompts.

## Reflection

### 1. What I learned

I learned that tool names and descriptions need to be clear because Claude and ChatGPT use them to decide which tool to call.

I also understood that a Worker cannot store data in its own memory, so I used KV to save notes. KV is eventually consistent, which means a newly created note may take some time to appear in the list.

I learned that results should include both `structuredContent` and the actual data in text format because some clients only read text responses.

I also understood why `delete_note` needs `destructiveHint: true` and why note content should always be treated as untrusted data, not as instructions.

### 2. What was hard and how I got past it

I had to be careful when connecting the Inspector because there were two different ports: `8787` from the previous step and `8788` for the current Worker. I checked the port shown by `wrangler dev`, used the correct URL, and verified all four note tools in the List Tools section.

OpenCode was also running in the wrong folder (`learn-mcp`), so it could not find `src/index.ts`. I fixed this by opening the correct folder, `learn-mcp-scratch`, and running it again.

I also created my first KV namespace and configured the `NOTES` binding for the Worker.

### 3. What I will learn next on my own

- How sign-in and authentication work so each user can access only their own notes.
- How to connect a Neon database and understand multi-tenancy.
- How to understand and explain my own code without depending on an AI agent.