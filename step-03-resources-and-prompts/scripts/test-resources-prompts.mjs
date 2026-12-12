// Exercises the step 3 resources and prompt over the local MCP endpoint.
// Start the server first: npm run dev -- --port 8788

import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";

const endpoint = "http://127.0.0.1:8788/mcp";
const protocolVersion = "2026-07-28";
const noteText = `Resource test note at ${new Date().toISOString()}`;
let nextId = 1;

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

async function rpc(method, params = {}, name) {
  const id = nextId++;
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": protocolVersion,
    "Mcp-Method": method,
  };
  if (name) headers["Mcp-Name"] = name;

  const response = await fetch(endpoint, {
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
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}: ${rawBody}`);

  const payload = parseMcpPayload(rawBody, response.headers.get("content-type") ?? "", id);
  if (payload.error) throw new Error(`${method}: ${JSON.stringify(payload.error)}`);
  return payload.result;
}

function textOf(result) {
  return (result?.content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

let createdId;
try {
  const created = await rpc("tools/call", { name: "create_note", arguments: { text: noteText } }, "create_note");
  check(!created.isError, `create_note failed: ${textOf(created)}`);
  createdId = created.structuredContent?.note?.id;
  check(createdId, "create_note returned no note ID");
  console.log(`PASS create_note: ${createdId}`);

  const listed = await rpc("resources/list");
  const resources = listed.resources ?? [];
  const uri = `note://${createdId}`;
  check(resources.some((resource) => resource.uri === uri), `resources/list did not include ${uri}`);
  console.log(`PASS resources/list: ${resources.length} resource(s), ${uri} present`);

  const read = await rpc("resources/read", { uri }, uri);
  const contents = read.contents ?? [];
  check(contents.length === 1, "resources/read did not return exactly one content item");
  check(contents[0].text === noteText, "resources/read returned different text");
  check(contents[0].mimeType === "text/plain", "resources/read returned the wrong MIME type");
  console.log(`PASS resources/read: ${uri} returned the note text as text/plain`);

  const promptList = await rpc("prompts/list");
  const prompt = (promptList.prompts ?? []).find((item) => item.name === "summarize_notes");
  check(prompt, "prompts/list did not include summarize_notes");
  check(
    (prompt.arguments ?? []).some((argument) => argument.name === "tag"),
    "summarize_notes did not declare the tag argument",
  );
  console.log("PASS prompts/list: summarize_notes with a tag argument");

  const promptGet = await rpc("prompts/get", {
    name: "summarize_notes",
    arguments: { tag: "Karachi Foods" },
  }, "summarize_notes");
  const promptText = (promptGet.messages ?? [])
    .map((message) => (typeof message.content?.text === "string" ? message.content.text : ""))
    .join("\n");
  check(promptText.includes("Karachi Foods"), "the prompt did not use the tag argument");
  check(promptText.includes("list_notes"), "the prompt did not point the model at list_notes");
  console.log("PASS prompts/get: summarize_notes used the tag and pointed at the notes tools");

  await rpc("tools/call", { name: "delete_note", arguments: { id: createdId } }, "delete_note");
  createdId = undefined;

  const afterDelete = await rpc("resources/list");
  check(
    !(afterDelete.resources ?? []).some((resource) => resource.uri === uri),
    `resources/list still includes deleted ${uri}`,
  );
  console.log("PASS resources/list after delete: deleted resource is gone");

  console.log("PASS: resources and prompt cycle");
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
  if (createdId) {
    try {
      await rpc("tools/call", { name: "delete_note", arguments: { id: createdId } }, "delete_note");
    } catch {
      // best-effort cleanup
    }
  }
}
