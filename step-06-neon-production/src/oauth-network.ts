// Network transport for Client ID Metadata Documents (CIMD).
//
// Better Auth's cimd() plugin asks the app to supply this transport because the
// security guarantees belong to the runtime. A Worker cannot pin a DNS answer
// the way a Node process can, so this transport does what the platform allows:
// HTTPS only, no credentials or fragments, blocked loopback/private hosts, a
// timeout, a response size cap, and no redirects. It lets 304 through because
// CIMD revalidates a cached document with If-None-Match.

const MAX_DOCUMENT_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 5000;

// Hostnames that never belong to a public OAuth client.
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
]);

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa"];

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function isPrivateIpv6(host: string): boolean {
  const value = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!value.includes(":")) return false;
  return (
    value === "::1" ||
    value === "::" ||
    value.startsWith("fe80") ||
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    value.startsWith("::ffff:127.") ||
    value.startsWith("::ffff:10.") ||
    value.startsWith("::ffff:192.168.")
  );
}

function assertPublicMetadataUrl(url: URL): void {
  if (url.protocol !== "https:") throw new Error("Client metadata must be fetched over HTTPS");
  if (url.username || url.password) throw new Error("Client metadata URL must not carry credentials");
  if (url.hash) throw new Error("Client metadata URL must not carry a fragment");

  const host = url.hostname.toLowerCase();
  if (BLOCKED_HOSTNAMES.has(host)) throw new Error(`Blocked client metadata host: ${host}`);
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new Error(`Blocked client metadata host: ${host}`);
  }
  if (isPrivateIpv4(host) || isPrivateIpv6(host)) {
    throw new Error(`Blocked private client metadata address: ${host}`);
  }
}

export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  assertPublicMetadataUrl(url);

  // redirect: "manual" keeps a 3xx from silently moving the fetch to another
  // host. The plugin treats a redirect as a failed registration.
  const response = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    throw new Error("Client metadata fetch refused a redirect");
  }

  return await enforceBodyLimit(response);
}

// A server can leave out content-length, so the declared size is only a cheap
// early check; the stream itself is capped so an oversized document cannot be
// buffered into memory. A 304 has no body and is returned untouched.
async function enforceBodyLimit(response: Response): Promise<Response> {
  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_DOCUMENT_BYTES) {
    await response.body?.cancel();
    throw new Error("Client metadata document is too large");
  }
  if (!response.body) return response;

  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DOCUMENT_BYTES) {
      await reader.cancel();
      throw new Error("Client metadata document is too large");
    }
    // Copy so each part is backed by a plain ArrayBuffer, which is what Blob
    // accepts under the current TypeScript lib types.
    chunks.push(new Uint8Array(value));
  }

  return new Response(new Blob(chunks), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
