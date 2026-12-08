# Step 00 — Readiness check

## Tool versions
- node: v26.14.0
- npm: 11.16.0
- git: 2.48.1.windows.1
- npx wrangler: 4.171.1
- date checked: 2026-12-08

| Check | Passed? | What I read |
|---|---|---|
| 1. Git & GitHub | [x] | Committed `step-00: readiness check`, tagged `step-00-done`, pushed to my fork. Verified commit and tag on GitHub. |
| 2. Terminal | [x] | Ran `cd`, node/npm/git/wrangler version checks. Set an env var in PowerShell and confirmed it is empty in a new window. |
| 3. Reading TypeScript | [x] | Function types, async/await, error handling. |
| 4. HTTP, JSON, APIs | [x] | Method, URL, headers, status, body, Bearer token. Ran `curl.exe -i` on the GitHub API. |
| 5. SQL basics | [x] | SELECT, WHERE, JOIN, GROUP BY, primary/foreign keys. |
| 6. Keeping secrets safe | [x] | Secrets go in `.dev.vars` locally and `wrangler secret put` in production. `.gitignore` covers `.dev.vars*` and `.env*`. If a key leaks: rotate first, then clean history. |
| 7. Working with an AI agent (zero-cost OpenCode route) | [x] | Used OpenCode with AGENTS.md and NOTES.md. Agent only proposes plans. I do commit, push and tag myself. No secrets shared with the agent. |

<!-- Route: zero-cost OpenCode. Skipped the paid Claude Project; substitute is OpenCode + AGENTS.md. Limit: no official mcp-server-dev skill. -->
<!-- Verified by agent: node/npm/git/wrangler versions, PowerShell env var, .gitignore secret lines. -->

## Reflection
- What I learned: Git push needs the right GitHub account, and the remote URL and saved credentials decide which account is used. I also learned why secrets must never go in git or AI prompts.
- What was hard and how I got past it: My push failed with 403 because my old account (ISMAIL-AHMED-SHAH) was saved in Windows. I fixed it by putting my username in the remote URL and removing the old login with git credential-manager, then logging in with the right account.
- What I will learn next on my own: How to build a remote MCP server on Cloudflare Workers, and how to read and explain my own more about TypeScript code instead of just accepting what the agent writes.