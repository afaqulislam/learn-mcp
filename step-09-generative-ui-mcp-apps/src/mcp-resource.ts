/**
 * The canonical MCP protected-resource identifier for this Worker.
 *
 * Better Auth's MCP plugin and requireMcpAuth must derive the same value from
 * BETTER_AUTH_URL. Keeping the rule in one module avoids a token audience
 * mismatch between the authorization server and the protected resource.
 */
export function mcpResourceFor(baseURL: string): string {
	const trimmed = baseURL.replace(/\/+$/, "");
	return trimmed.endsWith("/mcp") ? trimmed : `${trimmed}/mcp`;
}
