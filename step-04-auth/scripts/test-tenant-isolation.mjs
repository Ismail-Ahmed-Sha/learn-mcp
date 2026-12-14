// Proves two security properties over the real authenticated /mcp endpoint:
//   1. one user cannot read another user's notes, even in the same company;
//   2. a member cannot call the admin-only list_company_members tool.
//
// Start the server first: npm run dev -- --port 8788
// (Run npm run db:local once before the first test run.)

import { check, createTenant, rpc, textOf } from "./lib/test-client.mjs";

const stamp = new Date().toISOString();
let adminNoteId;
let memberNoteId;
let admin;
let member;

async function call(who, name, args = {}) {
  return rpc(who.token, "tools/call", { name, arguments: args }, name);
}

try {
  ({ admin, member } = await createTenant(["isolation-admin", "isolation-member"]));

  const created = await call(admin, "create_note", { text: `Admin note ${stamp}` });
  check(!created.isError, `admin create_note failed: ${textOf(created)}`);
  adminNoteId = created.structuredContent?.note?.id;
  check(adminNoteId, "admin create_note returned no ID");
  console.log(`PASS admin create_note: ${adminNoteId}`);

  const memberRead = await call(member, "get_note", { id: adminNoteId });
  check(memberRead.isError === true, "member read another user's note");
  check(
    textOf(memberRead).includes(`No note found with ID ${adminNoteId}`),
    `member read returned an unexpected error: ${textOf(memberRead)}`,
  );
  console.log("PASS isolation: member cannot get the admin's note by its ID");

  const memberList = await call(member, "list_notes");
  check(!memberList.isError, `member list_notes failed: ${textOf(memberList)}`);
  const memberNotes = memberList.structuredContent?.notes ?? [];
  check(
    !memberNotes.some((note) => note.id === adminNoteId),
    "member list_notes included the admin's note",
  );
  check(textOf(memberList) === "No notes found.", "member list_notes was not scoped to the member");
  console.log("PASS isolation: member list_notes does not include the admin's note");

  const memberCreated = await call(member, "create_note", { text: `Member note ${stamp}` });
  check(!memberCreated.isError, `member create_note failed: ${textOf(memberCreated)}`);
  memberNoteId = memberCreated.structuredContent?.note?.id;
  check(memberNoteId, "member create_note returned no ID");

  const adminRead = await call(admin, "get_note", { id: memberNoteId });
  check(adminRead.isError === true, "admin read the member's note");
  console.log("PASS isolation: admin cannot get the member's note by its ID");

  const memberAdminTool = await call(member, "list_company_members");
  check(memberAdminTool.isError === true, "member called the admin-only tool");
  check(
    textOf(memberAdminTool).includes("Forbidden (403)"),
    `member got an unexpected admin-tool error: ${textOf(memberAdminTool)}`,
  );
  console.log("PASS role: member is refused by list_company_members");

  const adminTool = await call(admin, "list_company_members");
  check(!adminTool.isError, `admin list_company_members failed: ${textOf(adminTool)}`);
  const members = adminTool.structuredContent?.members ?? [];
  check(
    members.some((row) => row.userId === member.user.id && row.role === "member"),
    "admin member list did not include the member with the member role",
  );
  check(
    members.some((row) => row.userId === admin.user.id && row.role === "admin"),
    "admin member list did not include the admin with the admin role",
  );
  console.log(`PASS role: admin list_company_members returned ${members.length} member(s)`);

  console.log("PASS: tenant isolation and role checks");
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  // Best-effort cleanup so reruns do not accumulate notes.
  for (const [who, id] of [
    [admin, adminNoteId],
    [member, memberNoteId],
  ]) {
    if (!who || !id) continue;
    try {
      await call(who, "delete_note", { id });
    } catch {
      // ignore cleanup failure
    }
  }
}
