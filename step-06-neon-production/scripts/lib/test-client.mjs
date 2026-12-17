// Shared test client for the local Worker.
//
// The business tools sit behind OAuth, and the local test client cannot complete a
// browser sign-in. Instead it signs users up through Better Auth's own API and
// mints short-lived access tokens with the auth server's local development
// signing key, so the tests exercise the real /mcp route: token verification,
// the tenant claim, the D1 membership lookup and the tools themselves.
//
// Nothing here prints cookies, tokens or key material.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SignJWT, exportJWK, generateKeyPair, importJWK } from "jose";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";

export const baseUrl = (process.env.MCP_TEST_BASE_URL ?? "http://127.0.0.1:8788").replace(/\/$/, "");
export const mcpUrl = `${baseUrl}/mcp`;
const protocolVersion = "2026-07-28";
const clientId = "local-test-client";

let nextId = 1;

function cookieHeader(setCookies) {
  return setCookies
    .map((cookie) => cookie.split(";")[0])
    .filter((pair) => pair.includes("="))
    .join("; ");
}

async function request(path, { method = "GET", body, cookie, headers = {} } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      origin: baseUrl,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  return response;
}

async function jsonOrFail(response, label) {
  const text = await response.text();
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function signUp(label) {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const body = {
    name: `${label} Test`,
    email: `${label}-${suffix}@example.test`,
    password: `local-test-password-${suffix}`,
  };

  const response = await request("/api/auth/sign-up/email", { method: "POST", body });
  const result = await jsonOrFail(response, `sign-up ${label}`);
  const cookie = cookieHeader(response.headers.getSetCookie?.() ?? []);
  if (!cookie) throw new Error(`sign-up ${label} returned no session cookie`);

  const sessionResponse = await request("/api/auth/get-session", { cookie });
  const session = await jsonOrFail(sessionResponse, `get-session ${label}`);
  let orgId = session?.session?.activeOrganizationId;

  // Sign-up can create the session before the user hook adds the personal
  // company, so ask the organization plugin for the memberships instead.
  if (!orgId) {
    const listResponse = await request("/api/auth/organization/list", { cookie });
    const organizations = await jsonOrFail(listResponse, `organization/list ${label}`);
    orgId = Array.isArray(organizations)
      ? organizations[0]?.id
      : organizations?.organizations?.[0]?.id;
  }

  if (!result.user?.id) throw new Error(`sign-up ${label} returned no user ID`);
  if (!orgId) throw new Error(`sign-up ${label} did not create a personal company`);

  return { cookie, user: result.user, orgId };
}

async function addMember(admin, member, { role }) {
  const inviteResponse = await request("/api/auth/organization/invite-member", {
    method: "POST",
    cookie: admin.cookie,
    body: { email: member.user.email, role, organizationId: admin.orgId },
  });
  const invitation = await jsonOrFail(inviteResponse, "invite-member");
  const invitationId = invitation.id ?? invitation.invitation?.id;
  if (!invitationId) throw new Error("invite-member returned no invitation ID");

  const acceptResponse = await request("/api/auth/organization/accept-invitation", {
    method: "POST",
    cookie: member.cookie,
    body: { invitationId },
  });
  await jsonOrFail(acceptResponse, "accept-invitation");
}

async function setActiveOrganization(member, organizationId) {
  const response = await request("/api/auth/organization/set-active", {
    method: "POST",
    cookie: member.cookie,
    body: { organizationId },
  });
  await jsonOrFail(response, "set-active");
}

const TEST_KEY_ID = "local-test-signing-key";

function localD1File() {
  const directory = join(process.cwd(), ".wrangler", "state", "v3", "d1", "miniflare-D1DatabaseObject");
  const file = readdirSync(directory).find((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
  if (!file) throw new Error("Local D1 database file not found; run npm run db:local first");
  return join(directory, file);
}

async function testKeyPair() {
  // A test-only key pair, kept under the gitignored .wrangler folder so reruns
  // reuse the same kid. The auth server's own private key is encrypted, so the
  // tests publish their own public key in the local JWKS instead of touching it.
  const path = join(process.cwd(), ".wrangler", "local-test-key.json");
  let saved;
  try {
    saved = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    const pair = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
    saved = {
      publicJwk: await exportJWK(pair.publicKey),
      privateJwk: await exportJWK(pair.privateKey),
    };
    writeFileSync(path, JSON.stringify(saved), { mode: 0o600 });
  }

  const database = new DatabaseSync(localD1File());
  try {
    const exists = database.prepare("SELECT id FROM jwks WHERE id = ?").get(TEST_KEY_ID);
    if (!exists) {
      const publicJwk = { ...saved.publicJwk, kid: TEST_KEY_ID, alg: "EdDSA", use: "sig" };
      database
        .prepare(
          "INSERT INTO jwks (id, publicKey, privateKey, createdAt, alg, crv) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(TEST_KEY_ID, JSON.stringify(publicJwk), "{}", new Date().toISOString(), "EdDSA", "Ed25519");
    }
  } finally {
    database.close();
  }

  return {
    kid: TEST_KEY_ID,
    alg: "EdDSA",
    key: await importJWK(saved.privateJwk, "EdDSA"),
  };
}

export async function mintAccessToken({ userId, orgId, key }) {
  return new SignJWT({ org_id: orgId, azp: clientId })
    .setProtectedHeader({ alg: key.alg, kid: key.kid })
    .setSubject(userId)
    // Better Auth's issuer is the auth base path, as the discovery metadata says.
    .setIssuer(`${baseUrl}/api/auth`)
    .setAudience(mcpUrl)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(key.key);
}

export async function createTestUser(label) {
  const user = await signUp(label);
  return user;
}

export async function createTenant(labels = ["admin", "member"]) {
  const [admin, member] = await Promise.all(labels.map((label) => signUp(label)));

  // The member joins the admin's company with the plain member role, then the
  // session is pointed at that company so the token carries its organization.
  await addMember(admin, member, { role: "member" });
  await setActiveOrganization(member, admin.orgId);

  const key = await testKeyPair();
  return {
    admin: {
      ...admin,
      token: await mintAccessToken({ userId: admin.user.id, orgId: admin.orgId, key }),
    },
    member: {
      ...member,
      token: await mintAccessToken({ userId: member.user.id, orgId: admin.orgId, key }),
    },
  };
}

export async function createSingleUser(label = "admin") {
  const user = await signUp(label);
  const key = await testKeyPair();
  return {
    ...user,
    token: await mintAccessToken({ userId: user.user.id, orgId: user.orgId, key }),
  };
}

export function parseMcpPayload(text, contentType, id) {
  if (!contentType.includes("text/event-stream")) return JSON.parse(text);

  const events = [];
  let data = [];

  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    if (line === "" && data.length > 0) {
      events.push(JSON.parse(data.join("\n")));
      data = [];
    }
  }
  if (data.length > 0) events.push(JSON.parse(data.join("\n")));

  return events.find((event) => event.id === id) ?? events.at(-1);
}

export async function rpc(token, method, params = {}, name) {
  const id = nextId++;
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": protocolVersion,
    "Mcp-Method": method,
  };
  if (name) headers["Mcp-Name"] = name;

  const response = await fetch(mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: protocolVersion,
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });

  const rawBody = await response.text();
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}: ${rawBody.slice(0, 300)}`);

  const payload = parseMcpPayload(rawBody, response.headers.get("content-type") ?? "", id);
  if (payload.error) throw new Error(`${method}: ${JSON.stringify(payload.error)}`);
  return payload.result;
}

export function textOf(result) {
  return (result?.content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function report(passMessage, error) {
  if (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  console.log(passMessage);
}
