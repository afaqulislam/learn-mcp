# Step 04: Security Review

## OAuth Redirect URI Validation

- OAuth redirect URIs must be registered with the Better Auth instance
- Redirect URLs must use HTTPS in production (HTTP allowed only in development)
- The `/oauth2/authorize` endpoint validates the `redirect_uri` parameter against registered values
- Missing or invalid redirect URIs result in authentication failure (400 response)

## Token Validation

- All MCP requests must include a valid Bearer access token
- Token verification checks: issuer (`iss`), audience (`aud`), signature (JWKS), and expiry
- Tokens missing required claims are rejected with JSON-RPC 401
- The `requireMcpAuth` middleware verifies tokens and passes verified claims to MCP handlers
- Access tokens are short-lived; refresh handled through OAuth authorization code flow

## JWT/JWKS Verification

- JWT plugin exposes JWKS endpoint for public key discovery
- Token signatures verified against configured JWKS keys
- `disableSettingJwtHeader: true` configured to avoid Workers runtime conflicts
- `/token` path disabled to prevent conflicts with MCP OAuth token handling
- Algorithm: RS256 (default for Better Auth)

## Organization Claim Integrity

- Organization ID (`orgId`) extracted only from verified token claims
- Never trusted from tool arguments, query parameters, or unverified headers
- On every MCP request, membership and role re-checked against D1 database
- Removed or demoted users immediately lose permissions on next request
- `creatorRole: "admin"` configured so first organization creator becomes admin
- Admin check for `list_company_members` verifies role from D1 membership table

## Membership and Role Checks

- Membership is the source of truth for authorization
- Role (`owner`, `admin`, `member`) stored in D1 `membership` table
- On every request, handler queries D1 for user's membership in the active organization
- If membership absent or role insufficient, request is denied (403/authorized error)
- Demoted members lose admin tool access on subsequent requests
- Removed members are completely denied access

## CIMD SSRF Protections

- CIMD plugin configured with MCP 2026-07-28 metadata profile
- Node.js transport not used directly in Workers runtime
- Custom Workers-safe transport implementation required
- Client metadata fetch must be SSRF-safe (no internal IP/localhost access)
- Redirect handling limited to authorized metadata profiles
- CIMD only used during sign-in flow for client registration metadata

## Redirect Handling

- OAuth authorization redirect URIs must match registered values exactly
- Post-login `postLogin` handler respects `shouldRedirect` setting
- Consent reference ID (`consentReferenceId`) binds selected organization to token
- All redirect URLs validated against Better Auth configuration

## Secret Management

- `BETTER_AUTH_SECRET` must be kept secure and not committed to git
- `.dev.vars.example` contains placeholder values only
- Real secrets entered via `cf workers secrets update BETTER_AUTH_SECRET`
- `.dev.vars` and `.env` files excluded from git via `.gitignore`
- No other secrets (OAuth client secrets, etc.) in source code or configuration

## CORS

- MCP endpoint `/mcp` responds with appropriate CORS headers for browser-based clients
- Origins validated against allowed list in Better Auth configuration
- Credentials mode set appropriately for cookie-based auth flows
- Preflight OPTIONS requests handled correctly

## Error Responses

- **401 Unauthenticated**: JSON-RPC 401 with `WWW-Authenticate` challenge header
- **403 Forbidden**: JSON-RPC 403 with `insufficient_scope` for missing scopes
- **400 Bad Request**: Invalid input, missing required fields, invalid organization ID
- **404 Not Found**: Resource or tool not found
- All error responses include machine-readable error codes and human-readable messages
- No stack traces or internal details exposed to clients

## Cross-Tenant Data Access Prevention

- Each organization's data isolated via organization-scoped KV keys
- D1 row-level security enforced via `app.tenant_id` setting
- All business queries carry `org_id` from verified authentication context
- Cross-tenant access attempts denied at tool handler level
- `list_company_members` only returns members of caller's verified organization

## Unresolved Security Limitations

- CIMD transport implementation: Workers-safe equivalent of Node transport needs verification
- Better Auth packages: Installation issues in current environment may affect full security feature testing
- Full OAuth flow (sign-in, consent, token refresh) requires completed Better Auth configuration
- End-to-end encryption of note content not implemented (notes stored in plaintext KV)

## Checklist for Production Deployment

- [ ] KV namespace `learn-mcp-step-04-notes` created with correct ID
- [ ] D1 database `learn-mcp-step-04-auth` migrated with schema
- [ ] `BETTER_AUTH_SECRET` set via `cf workers secrets update`
- [ ] `BETTER_AUTH_URL` set to deployed Worker URL
- [ ] OAuth client credentials configured (if social sign-in enabled)
- [ ] All automated tests pass (`npm test`)
- [ ] Typecheck passes (`npm run typecheck`)
- [ ] Cross-tenant isolation verified (different orgs cannot access each other's data)
- [ ] Admin authorization verified (only admin role can list company members)
- [ ] Unauthenticated 401 challenge verified
- [ ] Claude and ChatGPT MCP connection tested