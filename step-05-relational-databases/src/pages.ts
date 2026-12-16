// Minimal sign-in and consent pages for the OAuth flow.
//
// The MCP clients redirect a person here during authorization. The pages exist
// so the flow works end to end; the real product would replace them with the
// app's own UI. Both keep the OAuth query string that Better Auth signed and
// hand it straight back, so no redirect target is ever taken from the URL.

import { auth, baseURL } from "./auth";

const SECURITY_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai https://*.claude.ai https://chatgpt.com https://*.openai.com; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function page(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 24rem; margin: 3rem auto; padding: 0 1rem; }
  label { display: block; margin-top: 0.75rem; }
  input { width: 100%; padding: 0.5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: 0.5rem 1rem; }
  .muted { color: #555; font-size: 0.9rem; }
  .error { color: #b00020; }
</style>
</head>
<body>
${body}
</body>
</html>`;
  return new Response(html, { headers: SECURITY_HEADERS });
}

/** Same-origin check for the two form posts, so another site cannot post them. */
function assertSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true; // non-browser callers have no Origin
  return origin === new URL(baseURL).origin;
}

function oauthQueryOf(url: URL): string {
  return url.search.startsWith("?") ? url.search.slice(1) : url.search;
}

function copySetCookie(from: Headers, to: Headers): void {
  const cookies = from.getSetCookie?.() ?? [];
  for (const cookie of cookies) to.append("set-cookie", cookie);
}

export function renderLoginPage(oauthQuery: string, error?: string): Response {
  const hidden = `<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">`;
  return page(
    "Sign in",
    `<h1>Sign in</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/login">
  ${hidden}
  <label>Email <input type="email" name="email" autocomplete="email" required></label>
  <label>Password <input type="password" name="password" autocomplete="current-password" required minlength="8"></label>
  <button type="submit">Sign in</button>
</form>
<form method="post" action="/signup">
  ${hidden}
  <label>Name <input type="text" name="name" autocomplete="name" required></label>
  <label>Email <input type="email" name="email" autocomplete="email" required></label>
  <label>Password <input type="password" name="password" autocomplete="new-password" required minlength="8"></label>
  <button type="submit">Create account</button>
</form>
<p class="muted">Demo sign-up is open so the step can be tested. A real deployment would invite people per company.</p>`,
  );
}

export function renderConsentPage(oauthQuery: string, clientId: string, scope: string): Response {
  return page(
    "Authorize access",
    `<h1>Authorize access</h1>
<p><strong>${escapeHtml(clientId)}</strong> wants to read your company's sales data.</p>
<p class="muted">Scopes requested: ${escapeHtml(scope || "none listed")}</p>
<form method="post" action="/consent">
  <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
  <button type="submit" name="accept" value="true">Allow</button>
  <button type="submit" name="accept" value="false">Deny</button>
</form>`,
  );
}

async function redirectAfterAuth(request: Request, apiResponse: Response, target: string): Promise<Response> {
  const headers = new Headers({ location: target, "cache-control": "no-store" });
  copySetCookie(apiResponse.headers, headers);
  return new Response(null, { status: 302, headers });
}

export async function handleLoginPage(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = oauthQueryOf(url);

  if (request.method === "GET") return renderLoginPage(oauthQuery);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!assertSameOrigin(request)) return new Response("Forbidden", { status: 403 });

  const form = await request.formData();
  const email = String(form.get("email") ?? "");
  const password = String(form.get("password") ?? "");
  const submittedQuery = String(form.get("oauth_query") ?? "");

  const apiResponse = await auth.api.signInEmail({
    body: { email, password },
    headers: request.headers,
    asResponse: true,
  });
  if (!apiResponse.ok) return renderLoginPage(submittedQuery, "Wrong email or password.");
  return redirectAfterAuth(request, apiResponse, `/api/auth/oauth2/authorize?${submittedQuery}`);
}

export async function handleSignUpPage(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!assertSameOrigin(request)) return new Response("Forbidden", { status: 403 });

  const form = await request.formData();
  const name = String(form.get("name") ?? "");
  const email = String(form.get("email") ?? "");
  const password = String(form.get("password") ?? "");
  const oauthQuery = String(form.get("oauth_query") ?? "");

  const apiResponse = await auth.api.signUpEmail({
    body: { name, email, password },
    headers: request.headers,
    asResponse: true,
  });
  if (!apiResponse.ok) return renderLoginPage(oauthQuery, "Could not create that account. Try another email.");
  return redirectAfterAuth(request, apiResponse, `/api/auth/oauth2/authorize?${oauthQuery}`);
}

export async function handleConsentPage(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = oauthQueryOf(url);

  if (request.method === "GET") {
    return renderConsentPage(
      oauthQuery,
      url.searchParams.get("client_id") ?? "An app",
      url.searchParams.get("scope") ?? "",
    );
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!assertSameOrigin(request)) return new Response("Forbidden", { status: 403 });

  const form = await request.formData();
  const accept = String(form.get("accept") ?? "") === "true";
  const submittedQuery = String(form.get("oauth_query") ?? "");

  let apiResponse: Response;
  try {
    apiResponse = await auth.api.oauth2Consent({
      body: { accept, oauth_query: submittedQuery },
      headers: request.headers,
      asResponse: true,
    });
  } catch (err) {
    // Log only the status and the error body (code/message), never the cookies or the signed query.
    const e = err as { status?: unknown; statusCode?: number; body?: unknown; message?: string };
    console.error("consent failed", { status: e.status ?? e.statusCode, body: e.body, message: e.message });
    return new Response("Consent could not be saved. Please start the connection again.", { status: 400 });
  }
  if (!apiResponse.ok) {
    console.error("consent not ok", apiResponse.status, await apiResponse.clone().text());
    return new Response("Consent could not be saved.", { status: 400 });
  }

  const result = (await apiResponse.json()) as { redirect?: boolean; url?: string };
  if (!result.redirect || !result.url) return new Response("Consent could not be saved.", { status: 400 });

  return redirectAfterAuth(request, apiResponse, result.url);
}
