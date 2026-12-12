-- Align schema with Better Auth expected fields (D1/SQLite)
alter table "jwks" add column "alg" text;
alter table "jwks" add column "crv" text;

alter table "oauthAccessToken" add column "token" text;
alter table "oauthAccessToken" add column "sessionId" text references "session" ("id") on delete set null;
alter table "oauthAccessToken" add column "referenceId" text;
alter table "oauthAccessToken" add column "authorizationCodeId" text;
alter table "oauthAccessToken" add column "resources" text;
alter table "oauthAccessToken" add column "requestedUserInfoClaims" text;
alter table "oauthAccessToken" add column "refreshId" text references "oauthRefreshToken" ("id") on delete cascade;
alter table "oauthAccessToken" add column "expiresAt" date;
alter table "oauthAccessToken" add column "revoked" date;
alter table "oauthAccessToken" add column "confirmation" text;

-- D1/SQLite can't drop/alter nullability easily; rebuild oauthAccessToken to make legacy cols nullable.
create table if not exists "oauthAccessToken_new" (
  "id" text not null primary key,
  "token" text unique,
  "clientId" text not null references "oauthClient" ("clientId") on delete cascade,
  "sessionId" text references "session" ("id") on delete set null,
  "userId" text references "user" ("id") on delete cascade,
  "referenceId" text,
  "authorizationCodeId" text,
  "resources" text,
  "requestedUserInfoClaims" text,
  "refreshId" text references "oauthRefreshToken" ("id") on delete cascade,
  "expiresAt" date,
  "createdAt" date,
  "revoked" date,
  "confirmation" text,
  "scopes" text not null,
  -- legacy columns kept nullable so old rows don't break
  "accessToken" text,
  "refreshToken" text,
  "accessTokenExpiresAt" date,
  "refreshTokenExpiresAt" date,
  "updatedAt" date
);

insert into "oauthAccessToken_new" (
  "id","token","clientId","sessionId","userId","referenceId","authorizationCodeId","resources","requestedUserInfoClaims","refreshId","expiresAt","createdAt","revoked","confirmation","scopes","accessToken","refreshToken","accessTokenExpiresAt","refreshTokenExpiresAt","updatedAt"
)
select
  "id",
  coalesce("token","accessToken"),
  "clientId",
  "sessionId",
  "userId",
  "referenceId",
  "authorizationCodeId",
  "resources",
  "requestedUserInfoClaims",
  "refreshId",
  coalesce("expiresAt","accessTokenExpiresAt"),
  "createdAt",
  "revoked",
  "confirmation",
  "scopes",
  "accessToken",
  "refreshToken",
  "accessTokenExpiresAt",
  "refreshTokenExpiresAt",
  "updatedAt"
from "oauthAccessToken";

drop table "oauthAccessToken";
alter table "oauthAccessToken_new" rename to "oauthAccessToken";
create index if not exists "oauthAccessToken_token_idx" on "oauthAccessToken" ("token");
create index if not exists "oauthAccessToken_clientId_idx" on "oauthAccessToken" ("clientId");
create index if not exists "oauthAccessToken_userId_idx" on "oauthAccessToken" ("userId");

alter table "oauthConsent" add column "referenceId" text;
alter table "oauthConsent" add column "resources" text;
alter table "oauthConsent" add column "requestedUserInfoClaims" text;
