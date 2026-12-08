# Step 00 - Readiness Check

## Tool Versions

| Tool | Version |
|---|---|
| Node.js | v26.14.0 |
| npm | 11.16.0 |
| Git | 2.48.1.windows.1 |
| Wrangler | 4.171.1 |

**Date checked:** December 8, 2026

---

## Readiness Checklist

| # | Check | Passed? | What I Learned / My Result |
|---|---|:---:|---|
| 1 | **Git & GitHub** | [x] | Committed `step-00: readiness check`, created the `step-00-done` tag, and pushed everything to my fork. I also verified the commit and tag on GitHub. |
| 2 | **Terminal** | [x] | Practised `cd` and checked Node.js, npm, Git, and Wrangler versions. Set an environment variable in PowerShell and confirmed that it was empty in a newly opened terminal window. |
| 3 | **Reading TypeScript** | [x] | A quantity of `2.5` gives a validation error because quantity must be a positive whole number. `await fetch()` waits for the response. If the service returns `404`, the result is `{ ok: false, message: "Stock service answered 404" }`. |
| 4 | **HTTP, JSON & APIs** | [x] | Ran `curl.exe -i` on the GitHub API. Got a `200` response, `application/json` content type, and confirmed that `default_branch` was `main`. Also learned about HTTP methods, URLs, headers, status codes, response bodies, and Bearer tokens. |
| 5 | **SQL Basics** | [x] | Practised `SELECT`, `WHERE`, `JOIN`, and `GROUP BY`. The result for Karachi Foods was `500` (300 + 200). Order 12 was removed by the `WHERE` condition, and Lahore did not appear in the final result. Also understood how `orders.customer_id` connects to `customers.id` through a foreign key. |
| 6 | **Keeping Secrets Safe** | [x] | Learned to store local secrets in `.dev.vars` and production secrets using `wrangler secret put`. Added `.dev.vars*` and `.env*` to `.gitignore`. If a key gets leaked, I should rotate or revoke it first and then clean the Git history. |
| 7 | **Working with an AI Agent (OpenCode)** | [x] | Used OpenCode with `AGENTS.md` and `NOTES.md`. The agent only suggests plans, and I review and approve them. I handle commit, push, and tag myself. No secrets are shared with the agent. |

---

## Reflection

### 1. What I Learned

I learned that pushing code to GitHub requires the correct GitHub account. The remote URL and saved credentials determine which account is used.

I also understood why secrets and API keys should never be added to Git or shared in AI prompts.

### 2. What Was Difficult and How I Fixed It

My Git push failed with a `403` error because Windows was using my old GitHub account (`ISMAIL-AHMED-SHAH`) from its saved credentials.

I fixed this by adding my username to the remote URL and removing the old login using Git Credential Manager. After that, I logged in with the correct GitHub account and successfully pushed my changes.

### 3. What I Want to Learn Next

- How to build a remote MCP server using Cloudflare Workers.
- How to understand and explain my own TypeScript code.
- How to read the code written by an AI agent instead of just accepting its output without understanding it.

---

**Status:** All 7 readiness checks completed. Ready to move to the next step.
