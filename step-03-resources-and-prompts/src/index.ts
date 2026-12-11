import { createMcpHandler } from "agents/mcp";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

// Step 03 Notes MCP server: tools + resources + prompt, backed by Workers KV.
// Stateless per request: no request/user state is stored in module variables.
const SERVER_NAME = "learn-mcp-step-03";
const SERVER_VERSION = "0.0.1";

export interface Env {
  NOTES: KVNamespace;
}

type Note = {
  id: string;
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
};

type NoteSummary = {
  id: string;
  title: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  preview: string;
};

const NOTE_PREFIX = "note:";
const INDEX_KEY = "notes:index";
const NOTE_URI_PREFIX = "note://";

const NOTE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const TAG_RE = /^[a-z0-9][a-z0-9-_]{0,31}$/;

function textResult(text: string, structuredContent: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

function makePreview(content: string): string {
  const oneLine = content.replace(/\s+/g, " ").trim();
  return oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine;
}

function toSummary(note: Note): NoteSummary {
  return {
    id: note.id,
    title: note.title,
    tags: note.tags,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    preview: makePreview(note.content),
  };
}

function formatTags(tags: string[]): string {
  return tags.length > 0 ? tags.join(", ") : "(none)";
}

function formatNoteText(note: Note): string {
  return [
    `Note: ${note.title}`,
    `ID: ${note.id}`,
    `Tags: ${formatTags(note.tags)}`,
    `Created: ${note.createdAt}`,
    `Updated: ${note.updatedAt}`,
    "Content:",
    note.content,
  ].join("\n");
}

function formatSummaryLine(note: NoteSummary): string {
  return `- ${note.title} (id: ${note.id}) | tags: ${formatTags(note.tags)} | created: ${note.createdAt} | updated: ${note.updatedAt} | preview: ${note.preview}`;
}

function normalizeTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  const cleaned = tags.map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0);
  return [...new Set(cleaned)];
}

function isValidTag(tag: string): boolean {
  return TAG_RE.test(tag);
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(): string {
  return crypto.randomUUID();
}

function noteUri(id: string): string {
  return `${NOTE_URI_PREFIX}${id}`;
}

function parseNoteIdFromUri(uri: URL | string): string | null {
  const raw = typeof uri === "string" ? uri : uri.href;
  if (!raw.startsWith(NOTE_URI_PREFIX)) return null;
  const id = decodeURIComponent(raw.slice(NOTE_URI_PREFIX.length)).trim();
  if (!id || !NOTE_ID_RE.test(id)) return null;
  return id;
}

async function readIndex(env: Env): Promise<string[]> {
  const ids = await env.NOTES.get<string[]>(INDEX_KEY, "json");
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

async function writeIndex(env: Env, ids: string[]): Promise<void> {
  await env.NOTES.put(INDEX_KEY, JSON.stringify(ids));
}

async function readNote(env: Env, id: string): Promise<Note | null> {
  const note = await env.NOTES.get<Note>(`${NOTE_PREFIX}${id}`, "json");
  if (!note || typeof note !== "object") return null;
  if (
    typeof note.id !== "string" ||
    typeof note.title !== "string" ||
    typeof note.content !== "string" ||
    !Array.isArray(note.tags) ||
    typeof note.createdAt !== "string" ||
    typeof note.updatedAt !== "string"
  ) {
    return null;
  }
  return note;
}

async function readAllNotes(env: Env): Promise<Note[]> {
  const ids = await readIndex(env);
  const notes: Note[] = [];
  for (const id of ids) {
    const note = await readNote(env, id);
    if (note) notes.push(note);
  }
  return notes;
}

async function writeNote(env: Env, note: Note): Promise<void> {
  await env.NOTES.put(`${NOTE_PREFIX}${note.id}`, JSON.stringify(note));
}

async function deleteNoteRecord(env: Env, id: string): Promise<void> {
  await env.NOTES.delete(`${NOTE_PREFIX}${id}`);
}

function noteNotFound(id: string) {
  return textResult(
    `Note not found: "${id}". Use list_notes to see available note IDs, or resources/list to see available note resources. Then retry with a valid id.`,
    {
      ok: false,
      error: "note_not_found",
      id,
      nextStep: "Call list_notes or resources/list to find valid note IDs.",
    },
    true,
  );
}

function invalidInput(message: string, details: Record<string, unknown> = {}) {
  return textResult(message, { ok: false, error: "invalid_input", ...details }, true);
}

function resourceNotFoundMessage(uri: string): string {
  return `Resource not found: "${uri}". Use resources/list to see available note resources (note://{id}), then retry with an existing note URI.`;
}

export function createServer(env: Env): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        // Declared so clients know list-changed notifications are supported.
        resources: { listChanged: true },
      },
    },
  );

  // --- Tools (model-controlled actions) ---
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List saved account notes for Stockroom sales reps. Use this when the user asks to see notes, browse recent notes, or find a note before reading or deleting it. Returns note summaries (id, title, tags, timestamps, preview), not full content.",
      inputSchema: z.object({
        tag: z
          .string()
          .trim()
          .min(1)
          .max(32)
          .regex(TAG_RE, "Tag must be lowercase letters/numbers and may include '-' or '_'")
          .optional()
          .describe("Optional tag filter (lowercase). Example: 'follow-up'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of notes to return (1-50). Default: 20."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ tag, limit }) => {
      const notes = await readAllNotes(env);
      const normalizedTag = tag?.trim().toLowerCase();
      const filtered = normalizedTag ? notes.filter((n) => n.tags.includes(normalizedTag)) : notes;
      const limited = filtered.slice(0, limit);
      const summaries = limited.map(toSummary);
      const filterText = normalizedTag ? ` with tag "${normalizedTag}"` : "";
      const text =
        summaries.length === 0
          ? `No notes found${filterText}. Use create_note to add a note.`
          : [
              `Found ${summaries.length} note(s)${filterText}. Showing summaries; use get_note for full content or read the note://{id} resource.`,
              ...summaries.map(formatSummaryLine),
            ].join("\n");

      return textResult(text, {
        ok: true,
        count: summaries.length,
        totalMatched: filtered.length,
        filter: { tag: normalizedTag ?? null, limit },
        notes: summaries,
      });
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Get the full content of one note by its ID. Use this when the user asks to read, open, or show a specific note. If you do not know the ID, call list_notes first.",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(NOTE_ID_RE, "Note ID may contain letters, numbers, '-' and '_' only")
          .describe("The exact note ID to retrieve."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await readNote(env, id.trim());
      if (!note) return noteNotFound(id.trim());

      return textResult(formatNoteText(note), {
        ok: true,
        note,
      });
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Create a new account note. Use this when the user asks to save, add, or record a note (for example a call summary, follow-up, or customer request). Returns the created note including its generated ID.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("Short note title. Example: 'Called Ali at Karachi Foods'."),
        content: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe("The note body/content. Include the important details the sales rep needs later."),
        tags: z
          .array(
            z
              .string()
              .trim()
              .min(1)
              .max(32)
              .regex(TAG_RE, "Tags must be lowercase letters/numbers and may include '-' or '_'"),
          )
          .max(10)
          .optional()
          .describe("Optional tags for filtering. Use lowercase values like ['follow-up', 'karachi-foods']."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, content, tags }) => {
      const cleanTitle = title.trim();
      const cleanContent = content.trim();
      if (!cleanTitle) return invalidInput("Title cannot be empty. Provide a short descriptive title.", { field: "title" });
      if (!cleanContent) return invalidInput("Content cannot be empty. Provide the note details to save.", { field: "content" });

      const normalizedTags = normalizeTags(tags);
      for (const tag of normalizedTags) {
        if (!isValidTag(tag)) {
          return invalidInput(`Invalid tag "${tag}". Tags must match ${TAG_RE}.`, { field: "tags", tag });
        }
      }

      const timestamp = nowIso();
      const note: Note = {
        id: makeId(),
        title: cleanTitle,
        content: cleanContent,
        tags: normalizedTags,
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      await writeNote(env, note);
      const ids = await readIndex(env);
      await writeIndex(env, [note.id, ...ids.filter((existingId) => existingId !== note.id)]);

      // Notify connected clients that the resource list changed (no-op if not connected).
      server.sendResourceListChanged();

      return textResult(`Created note "${note.title}" (${note.id}).\n${formatNoteText(note)}`, {
        ok: true,
        note,
        resourceUri: noteUri(note.id),
      });
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Delete a note by its ID. Use this only when the user clearly asks to delete/remove a specific note. This action is destructive and cannot be undone. If you do not know the ID, call list_notes first.",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(NOTE_ID_RE, "Note ID may contain letters, numbers, '-' and '_' only")
          .describe("The exact note ID to delete."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const noteId = id.trim();
      const existing = await readNote(env, noteId);
      if (!existing) return noteNotFound(noteId);

      await deleteNoteRecord(env, noteId);
      const ids = await readIndex(env);
      await writeIndex(env, ids.filter((existingId) => existingId !== noteId));

      // Notify connected clients that the resource list changed (no-op if not connected).
      server.sendResourceListChanged();

      const deletedSummary = toSummary(existing);
      return textResult(
        [`Deleted note "${existing.title}" (${existing.id}).`, formatSummaryLine(deletedSummary)].join("\n"),
        {
          ok: true,
          deletedId: existing.id,
          deletedNote: deletedSummary,
        },
      );
    },
  );

  // --- Resource (application/user-controlled context): note://{id} ---
  // ResourceTemplate makes resources/list and resources/templates/list expose note resources.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await readAllNotes(env);
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            description: `Account note (${note.id})${note.tags.length ? ` [${note.tags.join(", ")}]` : ""}`,
            mimeType: "text/plain",
            annotations: {
              audience: ["user", "assistant"],
              priority: 0.7,
              lastModified: note.updatedAt,
            },
          })),
        };
      },
    }),
    {
      title: "Stockroom note",
      description:
        "Read-only account note content. Use resources/list to discover notes and resources/read to attach a specific note by URI (note://{id}).",
      mimeType: "text/plain",
    },
    async (uri) => {
      const id = parseNoteIdFromUri(uri);
      if (!id) {
        throw new Error(resourceNotFoundMessage(String(uri)));
      }
      const note = await readNote(env, id);
      if (!note) {
        throw new Error(resourceNotFoundMessage(noteUri(id)));
      }

      // Read-only: no writes/mutations here.
      return {
        contents: [
          {
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            mimeType: "text/plain",
            text: formatNoteText(note),
            annotations: {
              audience: ["user", "assistant"],
              priority: 0.7,
              lastModified: note.updatedAt,
            },
          },
        ],
      };
    },
  );

  // --- Prompt (user-controlled template) ---
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Prepare a prompt that asks the assistant to summarize Stockroom account notes. Optionally scope the summary to a single tag.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .min(1)
          .max(32)
          .regex(TAG_RE, "Tag must be lowercase letters/numbers and may include '-' or '_'")
          .optional()
          .describe("Optional tag to summarize (for example: follow-up)."),
      }),
    },
    async ({ tag }) => {
      const normalizedTag = tag?.trim().toLowerCase();
      const scopeLine = normalizedTag
        ? `Scope: only notes tagged "${normalizedTag}".`
        : "Scope: all available notes (or the most relevant recent notes if there are many).";
      const tagInstruction = normalizedTag
        ? `Use the \`list_notes\` tool with tag "${normalizedTag}" to find matching notes.`
        : "Use the `list_notes` tool to find available notes.";
      const resourceInstruction = normalizedTag
        ? `For each matching note, read it via the \`note://{id}\` resource (resources/read) or use \`get_note\` if needed.`
        : "For the notes you will summarize, read each one via the `note://{id}` resource (resources/read) or use `get_note` if needed.";

      return {
        title: normalizedTag ? `Summarize notes tagged ${normalizedTag}` : "Summarize notes",
        description: normalizedTag
          ? `User-triggered template for summarizing notes tagged \"${normalizedTag}\".`
          : "User-triggered template for summarizing available Stockroom notes.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "Summarize Stockroom account notes for a manager.",
                scopeLine,
                "",
                "How to prepare the summary:",
                `1. ${tagInstruction}`,
                `2. ${resourceInstruction}`,
                "3. Group related notes by account/topic when possible.",
                "4. Call out follow-ups, deadlines, and owners/dates if present.",
                "5. Keep the result concise and factual. Do not invent details that are not in the notes.",
                "",
                "Return:",
                "- A short overall summary",
                "- Key follow-ups/actions",
                "- Any risks or missing information",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}

// Stateless per-request handler. The factory builds a fresh McpServer for each request
// and closes over the Worker's env so tools/resources/prompts read KV safely.
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      const handler = createMcpHandler(() => createServer(env), { route: "/mcp" });
      return handler(request, env, ctx);
    }

    return new Response("Not Found. Use the MCP endpoint at /mcp.", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};
