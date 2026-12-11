import { createMcpHandler } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

// Intentionally BAD tool design example (for comparison only; not registered by the server).
// Problems: vague name, vague description, loose schema, no annotations, unstructured/unclear errors.
export function createBadServer() {
  const server = new McpServer({ name: "bad-notes-demo", version: "0.0.0" });

  server.registerTool(
    "doThing",
    {
      description: "Handles notes.",
      inputSchema: z.object({
        action: z.string().optional(),
        id: z.string().optional(),
        text: z.string().optional(),
      }),
      // No annotations: host cannot tell if this is safe/read-only/destructive.
    },
    async ({ action, id, text }) => {
      // Bad: one tool does everything; ambiguous action names; no structured output.
      if (action === "get") {
        if (!id) throw new Error("bad id");
        return { content: [{ type: "text", text: `note: ${id} ${text ?? ""}` }] };
      }
      if (action === "make") {
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "remove") {
        return { content: [{ type: "text", text: "deleted" }] };
      }
      return { content: [{ type: "text", text: "unknown action" }] };
    },
  );

  return server;
}

// Not used by the deployed server.
export default createMcpHandler(() => createBadServer(), { route: "/bad-mcp" });
