import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";

export type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
};

/** Apply the host's theme, CSS variables and fonts to the widget document. */
function applyHostTheme(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

/**
 * All three widgets share the standard ext-apps App lifecycle, including the
 * connect() handshake (needed for tool results) and host theme sync. No
 * client-specific APIs.
 */
export function createWidgetApp(name: string) {
  const app = new App({ name, version: "1.0.0" }, {});
  app.onhostcontextchanged = (ctx) => applyHostTheme(ctx as McpUiHostContext);
  void app.connect().then(() => applyHostTheme(app.getHostContext())).catch(() => undefined);
  return app;
}

export function textFromResult(result: ToolResult | null | undefined): string {
  const first = result?.content?.find((c) => c.type === "text");
  return typeof first?.text === "string" ? first.text : "";
}

export function structuredFromResult<T>(result: ToolResult | null | undefined): T | null {
  if (result?.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as T;
  }
  const text = textFromResult(result);
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
