// Exercises the notes tools over the local authenticated MCP endpoint.
// Start the server first: npm run dev -- --port 8788

import { check, createSingleUser, rpc, textOf } from "./lib/test-client.mjs";

const noteText = `Test note from scripts/test-notes-cycle.mjs at ${new Date().toISOString()}`;

async function call(user, name, args = {}) {
  return rpc(user.token, "tools/call", { name, arguments: args }, name);
}

let user;
let createdId;

try {
  user = await createSingleUser("notes-cycle");

  const created = await call(user, "create_note", { text: noteText });
  check(!created.isError, `create_note failed: ${textOf(created)}`);
  const createdNote = created.structuredContent?.note;
  check(createdNote?.id, `create_note returned no structured note: ${JSON.stringify(created)}`);
  check(createdNote.text === noteText, "create_note returned different text");
  createdId = createdNote.id;
  console.log(`PASS create_note: ${createdId} - ${textOf(created)}`);

  const listed = await call(user, "list_notes");
  check(!listed.isError, `list_notes failed: ${textOf(listed)}`);
  const listedNotes = listed.structuredContent?.notes ?? [];
  check(
    listedNotes.some((note) => note.id === createdId),
    `list_notes did not include ${createdId}`,
  );
  check(textOf(listed).includes(createdId), "list_notes text summary did not include the new ID");
  console.log(`PASS list_notes: ${listedNotes.length} note(s), new ID present`);

  const fetched = await call(user, "get_note", { id: createdId });
  check(!fetched.isError, `get_note failed: ${textOf(fetched)}`);
  check(fetched.structuredContent?.note?.text === noteText, "get_note returned different text");
  console.log(`PASS get_note: ${createdId} read back with the same text`);

  const missing = await call(user, "get_note", { id: "abc" });
  check(missing.isError === true, "get_note with ID abc should return isError");
  check(
    textOf(missing).includes("abc") && textOf(missing).includes("list_notes"),
    `missing-ID error is not recoverable: ${textOf(missing)}`,
  );
  console.log(`PASS get_note abc: recoverable error - ${textOf(missing)}`);

  const deleted = await call(user, "delete_note", { id: createdId });
  check(!deleted.isError, `delete_note failed: ${textOf(deleted)}`);
  check(deleted.structuredContent?.deleted === true, "delete_note did not report deleted: true");
  createdId = undefined;
  console.log(`PASS delete_note: note deleted`);

  const afterDelete = await call(user, "list_notes");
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
  if (user && createdId) {
    try {
      await call(user, "delete_note", { id: createdId });
    } catch {
      // best-effort cleanup
    }
  }
}
