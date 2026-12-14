https://learn-mcp-step-03.msmile.workers.dev/mcp


## What I built

The step 2 notes server, now exposing the same notes through all three MCP primitives. The notes tools stay (`list_notes`, `get_note`, `create_note`, `delete_note`), each note is also a resource at `note://{id}` through a resource template, and the server offers one prompt, `summarize_notes`, with an optional `tag` argument. Creating or deleting a note sends a resource list-changed notification through `handler.notify.resourcesChanged()`. The Worker is `learn-mcp-step-03`, stores notes in its own KV namespace `learn-mcp-step-03-notes` bound as `NOTES`.

## Choices

- **Resources for notes.** A note is data with a stable address that a person chooses to attach to a chat, so it is a resource, not another tool. `note://{id}` is a resource template; its `list` callback turns every saved note into a concrete resource for `resources/list`, and its read callback returns the note text as `text/plain`.
- **`ResourceNotFoundError` for a missing note.** `resources/read` on an unknown ID throws the protocol's not-found error instead of returning empty content or another note, so the host can tell the user the address is wrong.
- **Tools stay.** The model still needs actions to create, list, read and delete notes. The resource is a second, user-controlled path to the same data; it does not replace the tools.
- **One prompt, deliberately small.** `summarize_notes` is a message template a person picks, with an optional `tag` (treated as a topic or customer name, since notes do not have a tag field yet). It tells the model to use the notes tools or resources and to end with next actions. Prompts are still in the spec but rarely used, so this step keeps the prompt simple.
- **List-changed notifications.** `create_note` and `delete_note` call `handler.notify.resourcesChanged()`. The notification only reaches clients that have an open `subscriptions/listen` stream on the same handler, because the SDK's default event bus is in-process. That is fine for this local step; a multi-isolate production setup would need a shared bus (for example through a Durable Object or a Queue), which later steps can add.
- **Private, uncached results.** The SDK already defaults resource results for the 2026 revision to `ttlMs: 0` and `cacheScope: "private"`, so one caller's notes are not served from a shared cache. The notes are also still tenant-agnostic in this step; ownership checks arrive with auth.

## Tool, resource or prompt?

- `list_notes`, `get_note`, `create_note`, `delete_note`: **tools**. They perform actions or return data the model decides it needs, and they can carry schemas and annotations.
- `note://{id}`: **resource**. It is fixed data at an address, and the app or the user decides when to attach it. The same note is reachable through `get_note` when the model, rather than the person, needs it.
- `summarize_notes`: **prompt**. A person picks it, often from a menu, and optionally supplies the tag. It packages a repeatable request rather than new data or a new action.
- List-changed notifications: not a primitive. They are a signal that the resource list changed, and only interested clients listen for them.

## Why a skill instead of a prompt?

MCP prompts are user-controlled message templates, and few clients show them today. A skill served over MCP (step 10) is different: the server ships the procedure as a `skill://` resource, and the model loads it when the task needs it, in any client that can read resources. That makes skills better for reusable know-how that should travel with the server, while a prompt remains useful for a short, explicitly chosen request such as `summarize_notes`.

## How to run/test/deploy

The KV namespace for this step already exists (`learn-mcp-step-03-notes`). To create your own, run from this folder and put the returned `id` into the `NOTES` binding in `wrangler.jsonc`:

```bash
cd step-03-resources-and-prompts
npx wrangler kv namespace create learn-mcp-step-03-notes
```

Install, typecheck and run locally on port 8788 (the scripts expect that port):

```bash
npm install
npm run typecheck
npm run dev -- --port 8788
```

The local MCP endpoint is then `http://127.0.0.1:8788/mcp`. In another terminal, run the two scripts:

```bash
node scripts/test-notes-cycle.mjs
node scripts/test-resources-prompts.mjs
```

The first checks that the notes tools still work. The second creates a note, finds it in `resources/list`, reads it with `resources/read`, checks that `prompts/list` includes `summarize_notes`, runs the prompt with a tag, and confirms the deleted note disappears from the resource list.

To watch a list-changed notification, keep one terminal holding the subscription stream open:

```bash
curl -N -X POST http://127.0.0.1:8788/mcp \
  -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: subscriptions/listen" \
  --data-binary '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

It prints `notifications/subscriptions/acknowledged` first. In a second terminal, create a note while the stream is open:

```bash
curl -s -X POST http://127.0.0.1:8788/mcp \
  -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: tools/call" \
  -H "Mcp-Name: create_note" \
  --data-binary '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"text":"Notification test note"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

The first terminal then prints `notifications/resources/list_changed`. On Windows PowerShell, write the JSON body to a file and pass it with `--data-binary "@path\to\body.json"` to avoid quoting problems.

You can also use the MCP Inspector (`npx @modelcontextprotocol/inspector`) to list and read resources and run the prompt by hand.

Deploy (this publishes a public URL, so only when ready):

```bash
npx wrangler login
npm run deploy
```

Then add `https://learn-mcp-step-03.msmile.workers.dev/mcp` as a custom connector in Claude and ChatGPT, attach a `note://` resource, and run `summarize_notes`.

## Reflection

### 1. What I learned

_The three MCP primitives are controlled by different parties: the model picks tools, the app or user attaches resources, and the user picks prompts. I made each note a resource at `note://{id}` because a note is fixed data with its own address, and I kept the tools because the model still needs actions. I also learned that list-changed notifications only reach clients that have a `subscriptions/listen` stream open._

### 2. What was hard and how I got past it

_I faced a port conflict again when I tried to run wrangler dev. The old server was already running on port 8788, so the new server could not start properly. I checked the port, identified the old process, and stopped it before running the server again._

_I also had a similar folder issue in the previous step. OpenCode was opened in the wrong folder, so it could not find src/index.ts. I fixed it by opening the correct folder, and running it again._

_While working on this step, I also spent time understanding the difference between tools and resources. Tools perform actions, while resources provide data that can be accessed through a specific URI._

### 3. What I will learn next on my own

_How notifications can reach clients across several Workers with a shared event bus, because right now they only work inside one isolate. I also want to understand why `ResourceNotFoundError` is better than returning empty content, so I can explain it without the agent._
