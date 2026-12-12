-- Better Auth core + jwt + organization + oauth-provider (MCP) schema for D1/SQLite
-- Generated manually for Step 04 (Cloudflare D1). Apply with: cf d1 migrations apply <db-id> --local/--remote

create table if not exists "user" (
  "id" text not null primary key,
  "name" text not null,
  "email" text not null unique,
  "emailVerified" integer not null default 0,
  "image" text,
  "createdAt" date not null,
  "updatedAt" date not null
);

create table if not exists "session" (
  "id" text not null primary key,
  "expiresAt" date not null,
  "token" text not null unique,
  "createdAt" date not null,
  "updatedAt" date not null,
  "ipAddress" text,
  "userAgent" text,
  "userId" text not null references "user" ("id") on delete cascade,
  "activeOrganizationId" text
);

create table if not exists "account" (
  "id" text not null primary key,
  "accountId" text not null,
  "providerId" text not null,
  "userId" text not null references "user" ("id") on delete cascade,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" date,
  "refreshTokenExpiresAt" date,
  "scope" text,
  "password" text,
  "createdAt" date not null,
  "updatedAt" date not null
);

create table if not exists "verification" (
  "id" text not null primary key,
  "identifier" text not null,
  "value" text not null,
  "expiresAt" date not null,
  "createdAt" date,
  "updatedAt" date
);

create table if not exists "jwks" (
  "id" text not null primary key,
  "publicKey" text not null,
  "privateKey" text not null,
  "createdAt" date not null,
  "expiresAt" date
);

-- Better Auth organization plugin
create table if not exists "organization" (
  "id" text not null primary key,
  "name" text not null,
  "slug" text not null unique,
  "logo" text,
  "createdAt" date not null,
  "metadata" text
);

create table if not exists "member" (
  "id" text not null primary key,
  "organizationId" text not null references "organization" ("id") on delete cascade,
  "userId" text not null references "user" ("id") on delete cascade,
  "role" text not null,
  "createdAt" date not null
);

create table if not exists "invitation" (
  "id" text not null primary key,
  "organizationId" text not null references "organization" ("id") on delete cascade,
  "email" text not null,
  "role" text,
  "status" text not null,
  "expiresAt" date not null,
  "inviterId" text not null references "user" ("id") on delete cascade,
  "createdAt" date not null
);

-- OAuth provider / MCP tables (used by @better-auth/mcp oauthProvider)
create table if not exists "oauthApplication" (
  "id" text not null primary key,
  "name" text not null,
  "icon" text,
  "metadata" text,
  "clientId" text not null unique,
  "clientSecret" text,
  "redirectURLs" text not null,
  "type" text not null,
  "disabled" integer not null default 0,
  "userId" text references "user" ("id") on delete cascade,
  "createdAt" date not null,
  "updatedAt" date not null
);

create table if not exists "oauthAccessToken" (
  "id" text not null primary key,
  "accessToken" text not null unique,
  "refreshToken" text unique,
  "accessTokenExpiresAt" date not null,
  "refreshTokenExpiresAt" date,
  "clientId" text not null references "oauthApplication" ("clientId") on delete cascade,
  "userId" text references "user" ("id") on delete cascade,
  "scopes" text not null,
  "createdAt" date not null,
  "updatedAt" date not null
);

create table if not exists "oauthConsent" (
  "id" text not null primary key,
  "clientId" text not null references "oauthApplication" ("clientId") on delete cascade,
  "userId" text not null references "user" ("id") on delete cascade,
  "scopes" text not null,
  "createdAt" date not null,
  "updatedAt" date not null,
  "consentGiven" integer not null default 0
);

create index if not exists "session_userId_idx" on "session" ("userId");
create index if not exists "account_userId_idx" on "account" ("userId");
create index if not exists "member_orgId_idx" on "member" ("organizationId");
create index if not exists "member_userId_idx" on "member" ("userId");
create index if not exists "invitation_orgId_idx" on "invitation" ("organizationId");
create index if not exists "oauthAccessToken_clientId_idx" on "oauthAccessToken" ("clientId");
create index if not exists "oauthAccessToken_userId_idx" on "oauthAccessToken" ("userId");
create index if not exists "oauthConsent_clientId_idx" on "oauthConsent" ("clientId");
create index if not exists "oauthConsent_userId_idx" on "oauthConsent" ("userId");
