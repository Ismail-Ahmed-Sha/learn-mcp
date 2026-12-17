// Unit tests for the Client ID Metadata Document transport in
// src/oauth-network.ts. They need no Worker or network: a fake fetch returns
// the responses a hostile or misconfigured client host might send.
//
// Run with: npm test

import { fetchClientMetadataResource } from "../src/oauth-network.ts";

let failures = 0;

function check(condition, message) {
  if (condition) {
    console.log(`PASS ${message}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${message}`);
}

let calls = [];

function stubFetch(makeResponse) {
  calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return makeResponse();
  };
}

const realFetch = globalThis.fetch;

async function expectRejection(label, url, makeResponse, expectedText) {
  stubFetch(makeResponse);
  try {
    await fetchClientMetadataResource(url);
    check(false, `${label} should have been refused`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(
      message.includes(expectedText),
      `${label} refused with "${message}"`,
    );
  }
}

try {
  console.log("URL rules");

  await expectRejection(
    "an http URL",
    "http://claude.ai/oauth/client.json",
    () => new Response("{}"),
    "HTTPS",
  );
  await expectRejection(
    "localhost",
    "https://localhost/client.json",
    () => new Response("{}"),
    "Blocked client metadata host",
  );
  await expectRejection(
    "127.0.0.1",
    "https://127.0.0.1/client.json",
    () => new Response("{}"),
    "Blocked private client metadata address",
  );
  await expectRejection(
    "a private 10.x address",
    "https://10.1.2.3/client.json",
    () => new Response("{}"),
    "Blocked private client metadata address",
  );
  await expectRejection(
    "a link-local 169.254 address",
    "https://169.254.169.254/client.json",
    () => new Response("{}"),
    "Blocked private client metadata address",
  );
  await expectRejection(
    "a URL with credentials",
    "https://user:pass@claude.ai/client.json",
    () => new Response("{}"),
    "credentials",
  );
  await expectRejection(
    "a URL with a fragment",
    "https://claude.ai/client.json#fragment",
    () => new Response("{}"),
    "fragment",
  );

  console.log("Redirects");

  for (const status of [301, 302, 303, 307, 308]) {
    await expectRejection(
      `HTTP ${status}`,
      "https://claude.ai/client.json",
      () => new Response(null, { status }),
      "refused a redirect",
    );
  }
  check(
    calls.at(-1)?.init?.redirect === "manual",
    "the fetch runs with redirect: manual, not rely-on-error only",
  );

  console.log("Allowed responses");

  stubFetch(() => new Response(null, { status: 304 }));
  try {
    const response = await fetchClientMetadataResource("https://claude.ai/client.json");
    check(response.status === 304, "304 Not Modified is allowed through");
  } catch (error) {
    check(false, `304 should be allowed, but threw: ${String(error)}`);
  }

  const document = JSON.stringify({ client_id: "https://claude.ai/client.json" });
  stubFetch(
    () =>
      new Response(document, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  const response = await fetchClientMetadataResource("https://claude.ai/client.json");
  check(response.status === 200, "a 200 document is returned");
  check(
    response.headers.get("content-type") === "application/json",
    "the response keeps its content type",
  );
  check((await response.text()) === document, "the document body is unchanged");

  console.log("Size limit");

  await expectRejection(
    "a declared content-length over 64 KB",
    "https://claude.ai/client.json",
    () => new Response("{}", { headers: { "content-length": "70000" } }),
    "too large",
  );

  await expectRejection(
    "a body over 64 KB with no content-length header",
    "https://claude.ai/client.json",
    () => {
      const big = new Response("x".repeat(70000), {
        headers: { "content-type": "application/json" },
      });
      // A hostile host can simply omit the header.
      big.headers.delete("content-length");
      return big;
    },
    "too large",
  );

  console.log(failures === 0 ? "PASS: CIMD transport" : `FAIL: ${failures} check(s)`);
} finally {
  globalThis.fetch = realFetch;
}

if (failures > 0) process.exitCode = 1;
