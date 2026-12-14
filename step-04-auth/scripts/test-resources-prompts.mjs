// Exercises the resources and prompt over the local authenticated MCP endpoint.
// Start the server first: npm run dev -- --port 8788

import { check, createSingleUser, rpc, textOf } from "./lib/test-client.mjs";

const noteText = `Resource test note at ${new Date().toISOString()}`;

async function call(user, name, args = {}) {
  return rpc(user.token, "tools/call", { name, arguments: args }, name);
}

let user;
let createdId;

try {
  user = await createSingleUser("resources");

  const created = await call(user, "create_note", { text: noteText });
  check(!created.isError, `create_note failed: ${textOf(created)}`);
  createdId = created.structuredContent?.note?.id;
  check(createdId, "create_note returned no note ID");
  console.log(`PASS create_note: ${createdId}`);

  const listed = await rpc(user.token, "resources/list");
  const resources = listed.resources ?? [];
  const uri = `note://${createdId}`;
  check(resources.some((resource) => resource.uri === uri), `resources/list did not include ${uri}`);
  console.log(`PASS resources/list: ${resources.length} resource(s), ${uri} present`);

  const read = await rpc(user.token, "resources/read", { uri }, uri);
  const contents = read.contents ?? [];
  check(contents.length === 1, "resources/read did not return exactly one content item");
  check(contents[0].text === noteText, "resources/read returned different text");
  check(contents[0].mimeType === "text/plain", "resources/read returned the wrong MIME type");
  console.log(`PASS resources/read: ${uri} returned the note text as text/plain`);

  const promptList = await rpc(user.token, "prompts/list");
  const prompt = (promptList.prompts ?? []).find((item) => item.name === "summarize_notes");
  check(prompt, "prompts/list did not include summarize_notes");
  check(
    (prompt.arguments ?? []).some((argument) => argument.name === "tag"),
    "summarize_notes did not declare the tag argument",
  );
  console.log("PASS prompts/list: summarize_notes with a tag argument");

  const promptGet = await rpc(user.token, "prompts/get", {
    name: "summarize_notes",
    arguments: { tag: "Karachi Foods" },
  }, "summarize_notes");
  const promptText = (promptGet.messages ?? [])
    .map((message) => (typeof message.content?.text === "string" ? message.content.text : ""))
    .join("\n");
  check(promptText.includes("Karachi Foods"), "the prompt did not use the tag argument");
  check(promptText.includes("list_notes"), "the prompt did not point the model at list_notes");
  console.log("PASS prompts/get: summarize_notes used the tag and pointed at the notes tools");

  await call(user, "delete_note", { id: createdId });
  createdId = undefined;

  const afterDelete = await rpc(user.token, "resources/list");
  check(
    !(afterDelete.resources ?? []).some((resource) => resource.uri === uri),
    `resources/list still includes deleted ${uri}`,
  );
  console.log("PASS resources/list after delete: deleted resource is gone");

  console.log("PASS: resources and prompt cycle");
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
  if (user && createdId) {
    try {
      await call(user, "delete_note", { id: createdId });
    } catch {
      // best-effort cleanup
    }
  }
}
