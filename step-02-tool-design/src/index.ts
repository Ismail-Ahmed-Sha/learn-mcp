import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const NOTE_PREFIX = "note:";

const NoteSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1).max(4000),
});

type Note = z.infer<typeof NoteSchema>;

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function noteKey(id: string) {
  return `${NOTE_PREFIX}${id}`;
}

function textResult(text: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
  };
}

function recoverableError(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true as const };
}

async function readNote(notes: KVNamespace, id: string): Promise<Note | null> {
  const value = await notes.get(noteKey(id), { type: "json" });
  const parsed = NoteSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

async function listNotes(notes: KVNamespace): Promise<Note[]> {
  const listed = await notes.list({ prefix: NOTE_PREFIX });
  const values = await Promise.all(
    listed.keys.map(async (key) => {
      const id = key.name.slice(NOTE_PREFIX.length);
      return readNote(notes, id);
    }),
  );

  return values
    .filter((note): note is Note => note !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function createServer(notes: KVNamespace) {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description: "List saved account notes. Use when the user wants to see notes or find a note ID.",
      inputSchema: z.object({}),
      outputSchema: z.object({ notes: z.array(NoteSchema) }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const result = await listNotes(notes);
        const text =
          result.length === 0
            ? "No notes found."
            : result.map((note) => `${note.id}: ${note.text.slice(0, 80)}`).join("\n");
        return textResult(text, { notes: result });
      } catch (err) {
        console.error(err);
        return recoverableError("Could not list notes. Check KV configuration and try again.");
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description: "Read one saved account note by ID. Use after list_notes finds the right ID.",
      inputSchema: z.object({
        id: z.string().trim().min(1).max(100).describe("Note ID returned by list_notes or create_note"),
      }),
      outputSchema: z.object({ note: NoteSchema }),
      annotations: readOnlyAnnotations,
    },
    async ({ id }) => {
      try {
        const note = await readNote(notes, id);
        if (!note) return recoverableError(`No note found with ID ${id}. Use list_notes to find a valid ID.`);
        return textResult(`Note ${note.id}: ${note.text}`, { note });
      } catch (err) {
        console.error(err);
        return recoverableError(`Could not read note ${id}. Check KV configuration and try again.`);
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description: "Save an account note for a sales rep. Use when the user asks to remember or add a customer note.",
      inputSchema: z.object({
        text: z.string().trim().min(1).max(4000).describe("Note text to save; maximum 4000 characters"),
      }),
      outputSchema: z.object({ note: NoteSchema }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ text }) => {
      try {
        const note: Note = { id: crypto.randomUUID(), text };
        await notes.put(noteKey(note.id), JSON.stringify(note));
        return textResult(`Note created with ID ${note.id}.`, { note });
      } catch (err) {
        console.error(err);
        return recoverableError("Could not create note. Check KV configuration and try again.");
      }
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description: "Permanently delete one saved account note by ID. Use only when the user explicitly asks to remove it.",
      inputSchema: z.object({
        id: z.string().trim().min(1).max(100).describe("Note ID returned by list_notes or create_note"),
      }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const existing = await readNote(notes, id);
        if (!existing) return recoverableError(`No note found with ID ${id}. Use list_notes to find a valid ID.`);
        await notes.delete(noteKey(id));
        return textResult(`Note ${id} deleted.`, { id, deleted: true });
      } catch (err) {
        console.error(err);
        return recoverableError(`Could not delete note ${id}. Check KV configuration and try again.`);
      }
    },
  );

  return server;
}

const handler = createMcpHandler(() => createServer(env.NOTES), { route: "/mcp" });

export default { fetch: handler };
