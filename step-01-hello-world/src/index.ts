import { createMcpHandler } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

// Worker name is used as the MCP server name shown to clients.
const SERVER_NAME = "learn-mcp-step-01";
const SERVER_VERSION = "0.0.1";

/**
 * Build a fresh MCP server for each request.
 *
 * Why a factory: the handler is created once at module scope, but request
 * handling must stay stateless. Creating the McpServer (and registering tools)
 * inside this factory means no request-specific state is stored in module
 * variables, so concurrent requests cannot mix data.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  server.registerTool(
    "greet",
    {
      title: "Greet",
      description:
        "Return a friendly greeting for a person by name. Use this when the user asks to greet someone or wants a simple hello message.",
      inputSchema: z.object({
        name: z.string().min(1).describe("The name of the person to greet."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const message = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: message }],
        structuredContent: { greeting: message, name },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get time",
      description:
        "Return the current time. Use this when the user asks for the current time, optionally in a specific IANA timezone such as 'Asia/Karachi' or 'UTC'.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional IANA timezone name, for example 'Asia/Karachi' or 'America/New_York'. Defaults to UTC when omitted.",
          ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";

      // Validate the timezone by attempting to format with it. Intl throws a
      // RangeError for unknown/invalid IANA timezone names.
      let formatted: string;
      try {
        formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());
      } catch (error) {
        const reason = error instanceof RangeError ? error.message : "Unknown timezone error";
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `Invalid timezone: "${tz}". ${reason}. ` +
                "Please provide a valid IANA timezone name such as 'UTC', 'Asia/Karachi', or 'America/New_York'.",
            },
          ],
          structuredContent: {
            ok: false,
            error: "invalid_timezone",
            timezone: tz,
            message: reason,
          },
        };
      }

      const message = `Current time in ${tz}: ${formatted}`;
      return {
        content: [{ type: "text", text: message }],
        structuredContent: {
          ok: true,
          timezone: tz,
          iso: new Date().toISOString(),
          formatted,
        },
      };
    },
  );

  return server;
}

// Create the handler once at module level (no request data captured here).
// The factory runs per request and returns a fresh McpServer.
const handler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  async fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Serve MCP only at /mcp (and /mcp/*) to make the endpoint explicit.
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return handler(request, env, ctx);
    }

    return new Response("Not Found. Use the MCP endpoint at /mcp.", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};
