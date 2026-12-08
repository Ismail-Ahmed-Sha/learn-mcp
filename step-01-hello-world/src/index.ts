import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

function createServer() {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      description: "Greet a person by name. Use when the user asks to be greeted or says hello.",
      inputSchema: z.object({
        name: z.string().min(1).max(100).describe("The name of the person to greet"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}!` }],
    }),
  );

  server.registerTool(
    "get_time",
    {
      description: "Return the current date and time, optionally in an IANA timezone such as Asia/Karachi or UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("Optional IANA timezone, such as Asia/Karachi or America/New_York"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ timezone }) => {
      try {
        const text = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());

        return { content: [{ type: "text", text }] };
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `Unknown IANA timezone${timezone ? `: ${timezone}` : ""}. Use a name such as Asia/Karachi or UTC.`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(() => createServer(), { route: "/mcp" });

export default { fetch: handler };
