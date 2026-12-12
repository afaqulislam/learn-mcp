-- Rebuild oauthConsent so clientId references oauthClient(clientId) instead of legacy oauthApplication(clientId),
-- and align nullability with @better-auth/oauth-provider schema.
create table if not exists "oauthConsent_new" (
  "id" text not null primary key,
  "clientId" text not null references "oauthClient" ("clientId") on delete cascade,
  "userId" text references "user" ("id") on delete cascade,
  "referenceId" text,
  "resources" text,
  "requestedUserInfoClaims" text,
  "scopes" text not null,
  "createdAt" date,
  "updatedAt" date
);

insert into "oauthConsent_new" (
  "id","clientId","userId","referenceId","resources","requestedUserInfoClaims","scopes","createdAt","updatedAt"
)
select
  "id","clientId","userId","referenceId","resources","requestedUserInfoClaims","scopes","createdAt","updatedAt"
from "oauthConsent"
where "clientId" in (select "clientId" from "oauthClient");

drop table "oauthConsent";
alter table "oauthConsent_new" rename to "oauthConsent";
create index if not exists "oauthConsent_clientId_idx" on "oauthConsent" ("clientId");
create index if not exists "oauthConsent_userId_idx" on "oauthConsent" ("userId");
