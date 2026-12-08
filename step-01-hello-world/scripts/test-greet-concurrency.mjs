import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";

const endpoint = "http://127.0.0.1:8787/mcp";
const protocolVersion = "2026-07-28";
const concurrentCalls = 20;
const names = Array.from({ length: concurrentCalls }, (_, index) =>
  `Person-${String(index + 1).padStart(2, "0")}`,
);

function parseMcpPayload(text, contentType, id) {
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

async function callGreet(name, id) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": protocolVersion,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: protocolVersion,
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });

  const rawBody = await response.text();
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}: ${rawBody}`);

  const payload = parseMcpPayload(rawBody, response.headers.get("content-type") ?? "", id);
  if (payload.error) throw new Error(`${name}: ${JSON.stringify(payload.error)}`);
  if (payload.result?.isError) throw new Error(`${name}: ${JSON.stringify(payload.result)}`);

  const rendered = (payload.result?.content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  const expected = `Hello, ${name}!`;

  if (rendered !== expected) {
    throw new Error(`${name}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(rendered)}`);
  }

  return name;
}

try {
  const completedNames = await Promise.all(names.map((name, index) => callGreet(name, index + 1)));
  if (new Set(completedNames).size !== concurrentCalls) throw new Error("Duplicate names returned");
  console.log(`PASS: ${concurrentCalls} concurrent greet calls; every reply contained its own name.`);
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
