// Exercises the step 2 notes tools over the local MCP endpoint the way a client does.
// Start the server first: npm run dev -- --port 8788

import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";

const endpoint = "http://127.0.0.1:8788/mcp";
const protocolVersion = "2026-07-28";
const noteText = `Test note from scripts/test-notes-cycle.mjs at ${new Date().toISOString()}`;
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

function textOf(result) {
  return (result?.content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

async function callTool(name, args) {
  const id = nextId++;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": protocolVersion,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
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
  return payload.result;
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  const created = await callTool("create_note", { text: noteText });
  check(!created.isError, `create_note failed: ${textOf(created)}`);
  const createdNote = created.structuredContent?.note;
  check(createdNote?.id, `create_note returned no structured note: ${JSON.stringify(created)}`);
  check(createdNote.text === noteText, "create_note returned different text");
  console.log(`PASS create_note: ${createdNote.id} - ${textOf(created)}`);

  const listed = await callTool("list_notes", {});
  check(!listed.isError, `list_notes failed: ${textOf(listed)}`);
  const listedNotes = listed.structuredContent?.notes ?? [];
  check(
    listedNotes.some((note) => note.id === createdNote.id),
    `list_notes did not include ${createdNote.id}`,
  );
  check(textOf(listed).includes(createdNote.id), "list_notes text summary did not include the new ID");
  console.log(`PASS list_notes: ${listedNotes.length} note(s), new ID present`);

  const fetched = await callTool("get_note", { id: createdNote.id });
  check(!fetched.isError, `get_note failed: ${textOf(fetched)}`);
  check(fetched.structuredContent?.note?.text === noteText, "get_note returned different text");
  console.log(`PASS get_note: ${createdNote.id} read back with the same text`);

  const missing = await callTool("get_note", { id: "abc" });
  check(missing.isError === true, "get_note with ID abc should return isError");
  check(
    textOf(missing).includes("abc") && textOf(missing).includes("list_notes"),
    `missing-ID error is not recoverable: ${textOf(missing)}`,
  );
  console.log(`PASS get_note abc: recoverable error - ${textOf(missing)}`);

  const deleted = await callTool("delete_note", { id: createdNote.id });
  check(!deleted.isError, `delete_note failed: ${textOf(deleted)}`);
  check(deleted.structuredContent?.deleted === true, "delete_note did not report deleted: true");
  console.log(`PASS delete_note: ${createdNote.id} - ${textOf(deleted)}`);

  const afterDelete = await callTool("list_notes", {});
  check(!afterDelete.isError, `final list_notes failed: ${textOf(afterDelete)}`);
  const remaining = afterDelete.structuredContent?.notes ?? [];
  check(
    !remaining.some((note) => note.id === createdNote.id),
    `list_notes still includes deleted note ${createdNote.id}`,
  );
  console.log(`PASS list_notes after delete: ${remaining.length} note(s), deleted ID absent`);

  console.log("PASS: full create -> list -> get -> missing get -> delete -> list cycle");
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
