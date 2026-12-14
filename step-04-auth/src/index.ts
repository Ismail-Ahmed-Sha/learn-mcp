import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { auth, baseURL } from "./auth";
import { handleConsentPage, handleLoginPage, handleSignUpPage } from "./pages";

const NodeSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1).max(4000),
});

type Note = z.infer<typeof NodeSchema>;

type Identity = {
  userId: string;
  orgId: string;
  role: "admin" | "member";
};

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// Every key starts with the company and the owner. A note ID alone can never
// reach another person's note, because the prefix comes from the token.
function notePrefix(identity: Identity) {
  return `org:${identity.orgId}:user:${identity.userId}:note:`;
}

function noteKey(identity: Identity, id: string) {
  return `${notePrefix(identity)}${id}`;
}

function noteUri(id: string) {
  return `note://${id}`;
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

async function readNote(notes: KVNamespace, identity: Identity, id: string): Promise<Note | null> {
  const value = await notes.get(noteKey(identity, id), { type: "json" });
  const parsed = NodeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

async function listNotes(notes: KVNamespace, identity: Identity): Promise<Note[]> {
  const prefix = notePrefix(identity);
  const listed = await notes.list({ prefix });
  const values = await Promise.all(
    listed.keys.map(async (key) => {
      const id = key.name.slice(prefix.length);
      return readNote(notes, identity, id);
    }),
  );

  return values
    .filter((note): note is Note => note !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function firstVariable(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function createServer(notes: KVNamespace, identity: Identity) {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });

  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const saved = await listNotes(notes, identity);
      return {
        resources: saved.map((note) => ({
          uri: noteUri(note.id),
          name: `note-${note.id}`,
          title: `Note ${note.id}`,
          description: `Account note ${note.id}`,
          mimeType: "text/plain",
        })),
      };
    },
  });

  server.registerResource(
    "note",
    noteTemplate,
    {
      title: "Account note",
      description: "A saved account note, readable by its ID.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = firstVariable(variables.id);
      if (!id) throw new ResourceNotFoundError(uri.href);

      // A URI is an address, not a permission: the read is scoped to the
      // caller, and a note owned by someone else looks like a missing note.
      const note = await readNote(notes, identity, id);
      if (!note) throw new ResourceNotFoundError(uri.href, `No note found with ID ${id}.`);

      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: note.text }],
      };
    },
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description: "Summarize saved account notes, optionally for one tag or customer.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .max(100)
          .optional()
          .describe("Optional tag or customer name to focus on; omit to summarize every note."),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: tag
              ? `Summarize my account notes about "${tag}". Use list_notes to find them, then get_note or the note:// resources to read them. Group the summary by customer and end with next actions.`
              : "Summarize all my account notes. Use list_notes to find them, then get_note or the note:// resources to read them. Group the summary by customer and end with next actions.",
          },
        },
      ],
    }),
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description: "List your saved account notes. Use when the user wants to see notes or find a note ID.",
      inputSchema: z.object({}),
      outputSchema: z.object({ notes: z.array(NodeSchema) }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const result = await listNotes(notes, identity);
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
      description: "Read one of your saved account notes by ID. Use after list_notes finds the right ID.",
      inputSchema: z.object({
        id: z.string().trim().min(1).max(100).describe("Note ID returned by list_notes or create_note"),
      }),
      outputSchema: z.object({ note: NodeSchema }),
      annotations: readOnlyAnnotations,
    },
    async ({ id }) => {
      try {
        const note = await readNote(notes, identity, id);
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
      outputSchema: z.object({ note: NodeSchema }),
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
        await notes.put(noteKey(identity, note.id), JSON.stringify(note));
        // Tell clients that list resources to refresh; only listeners on this
        // handler's subscriptions/listen stream receive it.
        handler.notify.resourcesChanged();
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
      description: "Permanently delete one of your saved account notes by ID. Use only when the user explicitly asks to remove it.",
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
        const existing = await readNote(notes, identity, id);
        if (!existing) return recoverableError(`No note found with ID ${id}. Use list_notes to find a valid ID.`);
        await notes.delete(noteKey(identity, id));
        handler.notify.resourcesChanged();
        return textResult(`Note ${id} deleted.`, { id, deleted: true });
      } catch (err) {
        console.error(err);
        return recoverableError(`Could not delete note ${id}. Check KV configuration and try again.`);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in your company and their roles. Admin only; members are refused by the server, not just hidden.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string().optional(),
            email: z.string().optional(),
            role: z.string(),
          }),
        ),
      }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      // Hiding a tool from a list is not authorization. The role check runs on
      // every call, so a member who knows the name still gets a refusal.
      if (identity.role !== "admin") {
        return recoverableError("Forbidden (403): only company admins can list company members.");
      }
      try {
        const context = await auth.$context;
        const rows = (await context.adapter.findMany({
          model: "member",
          where: [{ field: "organizationId", value: identity.orgId }],
          limit: 100,
        })) as Array<{ userId: string; role: string }>;

        const members = await Promise.all(
          rows.map(async (row) => {
            const user = (await context.adapter.findOne({
              model: "user",
              where: [{ field: "id", value: row.userId }],
            })) as { name?: string; email?: string } | null;
            return { userId: row.userId, name: user?.name, email: user?.email, role: row.role };
          }),
        );

        const text = members.map((member) => `${member.email ?? member.userId}: ${member.role}`).join("\n");
        return textResult(text || "No members found.", { members });
      } catch (err) {
        console.error(err);
        return recoverableError("Could not list company members. Try again later.");
      }
    },
  );

  return server;
}

async function memberRole(orgId: string, userId: string): Promise<Identity["role"] | null> {
  const context = await auth.$context;
  const member = (await context.adapter.findOne({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: userId },
    ],
  })) as { role?: string } | null;

  if (!member) return null;
  return member.role === "admin" ? "admin" : "member";
}

function claimsOf(authInfo: AuthInfo | undefined): Identity | null {
  const extra = authInfo?.extra as { userId?: string; orgId?: string; role?: string } | undefined;
  if (!extra?.userId || !extra.orgId) return null;
  return {
    userId: extra.userId,
    orgId: extra.orgId,
    role: extra.role === "admin" ? "admin" : "member",
  };
}

// Annotated so the tool handlers can call handler.notify without a circular
// type inference between the handler and its factory.
const handler: ReturnType<typeof createMcpHandler> = createMcpHandler(
  (ctx) => {
    const identity = claimsOf(ctx.authInfo);
    if (!identity) {
      // Fail closed: a request without a tenant context never reaches a tool.
      throw new Error("Missing tenant context on an authenticated MCP request");
    }
    return createServer(env.NOTES, identity);
  },
  { route: "/mcp", legacy: "reject" },
);

const mcpResource = `${baseURL}/mcp`;

// requireMcpAuth verifies the bearer token (signature, issuer, audience and
// expiry) and answers with an RFC 9728 challenge when it is missing. The
// company comes from the verified token; the role is re-read from D1 here, on
// every request, so a removal or demotion takes effect on the next call.
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const userId = typeof claims.sub === "string" ? claims.sub : "";
    const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
    if (!userId || !orgId) {
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32001, message: "This token is not bound to a company. Reconnect the connector." },
          id: null,
        },
        { status: 403 },
      );
    }

    const role = await memberRole(orgId, userId);
    if (!role) {
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32003, message: "Your company membership was not found. Reconnect the connector." },
          id: null,
        },
        { status: 403 },
      );
    }

    const authorization = request.headers.get("authorization") ?? "";
    const token = authorization.replace(/^Bearer\s+/i, "");
    return handler.fetch(request, {
      authInfo: {
        token,
        clientId: String(claims.azp ?? claims.client_id ?? "unknown"),
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
        extra: { userId, orgId, role },
      },
    });
  },
  { resource: mcpResource },
);

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // The OAuth provider owns /api/auth (authorize, token, consent) and the
    // well-known discovery documents MCP clients look for.
    if (url.pathname.startsWith("/api/auth") || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }
    if (url.pathname === "/mcp") return protectedMcp(request);
    if (url.pathname === "/login") return handleLoginPage(request);
    if (url.pathname === "/signup") return handleSignUpPage(request);
    if (url.pathname === "/consent") return handleConsentPage(request);

    return new Response("Not found", { status: 404 });
  },
};
