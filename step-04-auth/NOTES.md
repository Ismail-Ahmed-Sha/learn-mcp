https://learn-mcp-step-04.msmile.workers.dev/mcp

> Deployed and tested in Claude and ChatGPT (screenshots: `claude.png`, `chatgpt.png`).

## What I built

The step 3 notes server, now behind sign-in. A user signs up or signs in through Better Auth (`/login`, `/signup`), the MCP client completes the OAuth flow and receives an access token, and every request to `/mcp` must present it. Each user belongs to a company (a tenant) with a role (`admin` or `member`), and a first sign-in creates a personal company with the user as its admin.

Every notes key is prefixed with the company and the owner's user ID (`org:<orgId>:user:<userId>:note:<noteId>`), built from the verified token, never from tool input. A note ID on its own cannot reach another person's note. The four notes tools and the `note://{id}` resource are all scoped this way. A new `list_company_members` tool is admin-only and refuses members with a 403-style error, checked inside the handler on every call.

The Worker is `learn-mcp-step-04`, with notes in its own KV namespace bound as `NOTES` and Better Auth data in its own D1 database bound as `AUTH_DB`.

## Choices

- **D1 for auth only.** Users, sessions, OAuth clients and codes live in D1; notes stay in KV. Business data moves to Neon in step 5, so auth data and business data never share a store.
- **The tenant comes from the token.** The `org_id` claim is added to the access token from the session's active company, with a membership-row fallback for the first sign-in, where the session can exist before the user hook has created the personal company. No tool takes a company or user ID as input.
- **Role is not a claim.** The token carries only the company. The role is re-read from the `member` table on every request, so a removal or demotion takes effect on the next call.
- **`/token` is disabled.** Better Auth's session JWTs share the access-token signing key, so the resource server must never accept one. `disabledPaths: ["/token"]` removes the easy way to mint one, and `/mcp` validates issuer, audience, expiry and the `azp` claim.
- **CIMD is the client registration path.** `cimd()` from `@better-auth/cimd` is configured, with Dynamic Client Registration left off because the 2026-07-28 spec prefers Client ID Metadata Documents. The transport is our own, so its rules are ours to enforce and test.
- **Two pages, no redirect from input.** The sign-in and consent pages keep the OAuth query string Better Auth signed and hand it straight back to `/api/auth/oauth2/authorize` or the consent endpoint. No redirect target is ever taken from the URL, and both form posts check `Origin`.
- **`zod/v4` is aliased to `zod`.** Better Auth imports `zod/v4` while the MCP SDK imports `zod`; without the alias the bundle carried two copies and failed at startup with `ZodLazy is not a constructor`.
- **`BETTER_AUTH_URL` is set in `wrangler.jsonc` `vars`.** Without it the base URL falls back to `http://127.0.0.1:8788`, so the issuer, audience and discovery metadata would point at localhost after deploy. Locally `.dev.vars` overrides it.
- **Page headers had to be fixed for real browsers.** The local scripts are not browsers, so two problems only showed up on the deployed sign-in and consent pages. With `Referrer-Policy: no-referrer` a browser sends `Origin: null` on a same-origin POST, so my own Origin check returned 403; I changed it to `same-origin`. The CSP `form-action 'self'` also blocks the redirect after a form post, so the consent page did nothing when Claude's callback was on `claude.ai`; I allowed only the Claude and ChatGPT hosts instead of removing the rule.

## Security review

Checked: token validation (signature, issuer, audience, expiry, `azp`, and a company claim), no secret in client code or git, `.dev.vars` ignored and `.dev.vars.example` placeholder-only, no CORS headers on `/mcp`, per-user KV scoping, role checked per call in the handler, HTML escaped on both pages, security headers on both pages, no redirect target taken from user input, no token or key values in logs.

Fixed one gap in the CIMD transport (`src/oauth-network.ts`): the 64 KB limit was checked only against `content-length`, which a hostile client host can leave out. The response is now read through a stream that cancels past 64 KB, so an oversized document cannot be buffered into memory. The earlier behaviour for redirects and `304 Not Modified` is unchanged: `redirect: "manual"`, an explicit refusal of 301, 302, 303, 307 and 308, and 304 allowed because the plugin revalidates a cached document with `If-None-Match`. `npm test` covers each case.

## How to run/test/deploy

Create this step's own resources (the IDs in `wrangler.jsonc` are mine; replace them with yours):

```bash
cd step-04-auth
npx wrangler kv namespace create learn-mcp-step-04-notes
npx wrangler d1 create learn-mcp-step-04-auth
```

Put the returned KV `id` into the `NOTES` binding and the D1 `database_id` into `AUTH_DB`. Set `BETTER_AUTH_URL` in `wrangler.jsonc` `vars` to the deployed URL. Then copy `.dev.vars.example` to `.dev.vars` and set `BETTER_AUTH_SECRET` to a long random value (for example `openssl rand -base64 32`, or any password manager's generator). Never commit `.dev.vars`.

Install, migrate the local D1 database, typecheck and run:

```bash
npm install
npm run db:local
npm run typecheck
npm test
npm run dev -- --port 8788
```

`npm test` needs no server: it unit-tests the Client ID Metadata Document transport (HTTPS only, blocked private hosts, refused redirects, allowed 304, size limit).

The local MCP endpoint is `http://127.0.0.1:8788/mcp`. The three end-to-end scripts need the dev server running, and they sign users up through Better Auth and mint short-lived test tokens with a local-only test key, so they exercise the real token check, tenant claim, D1 role lookup and tools:

```bash
node scripts/test-tenant-isolation.mjs
node scripts/test-notes-cycle.mjs
node scripts/test-resources-prompts.mjs
```

The first proves that a member cannot read the admin's note by its ID, that `list_notes` stays scoped to the owner, that an admin cannot read a member's note either, that a member is refused by `list_company_members`, and that the admin's call succeeds and lists both roles. The other two check the notes cycle and the resources and prompt cycle over the authenticated endpoint.

Deploy (this publishes a public URL, so only when ready):

```bash
npx wrangler login
npx wrangler secret put BETTER_AUTH_SECRET
npm run db:remote
npm run deploy
```

`npm run db:remote` applies the auth migrations to the remote D1 database. Use a fresh random secret in production, different from the local one, and never paste it into git, chat or prompts.

Then add `https://learn-mcp-step-04.msmile.workers.dev/mcp` as a custom connector in Claude and ChatGPT, sign in, create a note, and confirm a second account sees none of it. Test ChatGPT's sign-in only on the deployed URL. Add the screenshots as `claude.png` and `chatgpt.png`.

## Reflection

### 1. What I learned

I learned that passing local tests does not always mean everything will work correctly in the browser. All my local scripts passed, but when I tested the actual browser flow, I found two bugs that the scripts could not catch because they were not testing the real browser experience.

I also learned that the tenant should come from the company and user token, never from the tool input. This is important for security because users should only be able to access their own company's data.

Another important thing I learned is that the user's role should be checked from the database on every request instead of trusting the role provided by the client.

I also got more familiar with debugging tools like `wrangler tail` and the browser's F12 Developer Console to find and understand errors.

### 2. What was hard and how I got past it

The main challenge was that all local scripts were passing, but the actual browser flow still had two bugs. This helped me understand that script testing alone is not enough. I also need to test the application in a real browser.

I learned to check `wrangler tail` for server-side errors and use the browser's F12 console to find client-side problems. These tools helped me understand where the issues were coming from.

### 3. What I will learn next on my own

- How to improve browser testing so I can catch problems before they reach the final testing stage.
- How tenant isolation and role-based access work in real applications.
- How to use debugging tools like `wrangler tail` and the browser console more confidently.
- How to find and fix bugs in my own code without depending completely on an AI agent.
