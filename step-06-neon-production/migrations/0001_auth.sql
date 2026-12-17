-- Better Auth schema for Cloudflare D1.
--
-- Generated with `npx auth generate --config src/auth-cli.ts --adapter drizzle
-- --dialect sqlite`, then written out for the raw D1 binding instead of a
-- Drizzle client. Two differences matter:
--   * columns keep Better Auth's own field names (camelCase), because the D1
--     adapter queries them directly;
--   * dates are ISO-8601 TEXT and booleans are INTEGER 0/1, which is how the
--     adapter stores them on SQLite.
-- Apply with: npm run db:local  (or `wrangler d1 migrations apply <db> --remote`).

CREATE TABLE IF NOT EXISTS `user` (
  `id` TEXT PRIMARY KEY,
  `name` TEXT NOT NULL,
  `email` TEXT NOT NULL UNIQUE,
  `emailVerified` INTEGER NOT NULL DEFAULT 0,
  `image` TEXT,
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `updatedAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS `session` (
  `id` TEXT PRIMARY KEY,
  `expiresAt` TEXT NOT NULL,
  `token` TEXT NOT NULL UNIQUE,
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `updatedAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `ipAddress` TEXT,
  `userAgent` TEXT,
  `userId` TEXT NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
  `activeOrganizationId` TEXT
);

CREATE INDEX IF NOT EXISTS `session_userId_idx` ON `session` (`userId`);

CREATE TABLE IF NOT EXISTS `account` (
  `id` TEXT PRIMARY KEY,
  `accountId` TEXT NOT NULL,
  `providerId` TEXT NOT NULL,
  `userId` TEXT NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
  `accessToken` TEXT,
  `refreshToken` TEXT,
  `idToken` TEXT,
  `accessTokenExpiresAt` TEXT,
  `refreshTokenExpiresAt` TEXT,
  `scope` TEXT,
  `password` TEXT,
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `updatedAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS `account_userId_idx` ON `account` (`userId`);

CREATE TABLE IF NOT EXISTS `verification` (
  `id` TEXT PRIMARY KEY,
  `identifier` TEXT NOT NULL,
  `value` TEXT NOT NULL,
  `expiresAt` TEXT NOT NULL,
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `updatedAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS `verification_identifier_idx` ON `verification` (`identifier`);

CREATE TABLE IF NOT EXISTS `jwks` (
  `id` TEXT PRIMARY KEY,
  `publicKey` TEXT NOT NULL,
  `privateKey` TEXT NOT NULL,
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `expiresAt` TEXT,
  `alg` TEXT,
  `crv` TEXT
);

CREATE TABLE IF NOT EXISTS `organization` (
  `id` TEXT PRIMARY KEY,
  `name` TEXT NOT NULL,
  `slug` TEXT NOT NULL UNIQUE,
  `logo` TEXT,
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `metadata` TEXT
);

CREATE TABLE IF NOT EXISTS `member` (
  `id` TEXT PRIMARY KEY,
  `organizationId` TEXT NOT NULL REFERENCES `organization`(`id`) ON DELETE CASCADE,
  `userId` TEXT NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
  `role` TEXT NOT NULL DEFAULT 'member',
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS `member_organizationId_idx` ON `member` (`organizationId`);
CREATE INDEX IF NOT EXISTS `member_userId_idx` ON `member` (`userId`);

CREATE TABLE IF NOT EXISTS `invitation` (
  `id` TEXT PRIMARY KEY,
  `organizationId` TEXT NOT NULL REFERENCES `organization`(`id`) ON DELETE CASCADE,
  `email` TEXT NOT NULL,
  `role` TEXT,
  `status` TEXT NOT NULL DEFAULT 'pending',
  `expiresAt` TEXT NOT NULL,
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `inviterId` TEXT NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS `invitation_organizationId_idx` ON `invitation` (`organizationId`);
CREATE INDEX IF NOT EXISTS `invitation_email_idx` ON `invitation` (`email`);

CREATE TABLE IF NOT EXISTS `oauthClient` (
  `id` TEXT PRIMARY KEY,
  `clientId` TEXT NOT NULL UNIQUE,
  `clientSecret` TEXT,
  `clientDiscoveryId` TEXT,
  `disabled` INTEGER DEFAULT 0,
  `skipConsent` INTEGER,
  `enableEndSession` INTEGER,
  `subjectType` TEXT,
  `scopes` TEXT,
  `clientCredentialsScopes` TEXT DEFAULT '[]',
  `userId` TEXT REFERENCES `user`(`id`) ON DELETE CASCADE,
  `createdAt` TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `updatedAt` TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `name` TEXT,
  `uri` TEXT,
  `icon` TEXT,
  `contacts` TEXT,
  `tos` TEXT,
  `policy` TEXT,
  `softwareId` TEXT,
  `softwareVersion` TEXT,
  `softwareStatement` TEXT,
  `redirectUris` TEXT NOT NULL,
  `postLogoutRedirectUris` TEXT,
  `backchannelLogoutUri` TEXT,
  `backchannelLogoutSessionRequired` INTEGER,
  `tokenEndpointAuthMethod` TEXT,
  `applicationType` TEXT,
  `jwks` TEXT,
  `jwksUri` TEXT,
  `grantTypes` TEXT,
  `responseTypes` TEXT,
  `requirePKCE` INTEGER,
  `dpopBoundAccessTokens` INTEGER DEFAULT 0,
  `referenceId` TEXT,
  `metadata` TEXT
);

CREATE INDEX IF NOT EXISTS `oauthClient_userId_idx` ON `oauthClient` (`userId`);

CREATE TABLE IF NOT EXISTS `oauthResource` (
  `id` TEXT PRIMARY KEY,
  `identifier` TEXT NOT NULL UNIQUE,
  `name` TEXT NOT NULL,
  `accessTokenTtl` INTEGER,
  `refreshTokenTtl` INTEGER,
  `signingAlgorithm` TEXT,
  `signingKeyId` TEXT,
  `allowedScopes` TEXT,
  `customClaims` TEXT,
  `dpopBoundAccessTokensRequired` INTEGER DEFAULT 0,
  `disabled` INTEGER DEFAULT 0,
  `createdAt` TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `updatedAt` TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `policyVersion` INTEGER DEFAULT 1,
  `metadata` TEXT
);

CREATE TABLE IF NOT EXISTS `oauthClientResource` (
  `id` TEXT PRIMARY KEY,
  `clientId` TEXT NOT NULL REFERENCES `oauthClient`(`clientId`) ON DELETE CASCADE,
  `resourceId` TEXT NOT NULL REFERENCES `oauthResource`(`identifier`) ON DELETE CASCADE,
  `metadata` TEXT,
  `createdAt` TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS `oauthClientResource_clientId_resourceId_uidx`
  ON `oauthClientResource` (`clientId`, `resourceId`);
CREATE INDEX IF NOT EXISTS `oauthClientResource_clientId_idx` ON `oauthClientResource` (`clientId`);
CREATE INDEX IF NOT EXISTS `oauthClientResource_resourceId_idx` ON `oauthClientResource` (`resourceId`);

CREATE TABLE IF NOT EXISTS `oauthRefreshToken` (
  `id` TEXT PRIMARY KEY,
  `token` TEXT NOT NULL UNIQUE,
  `clientId` TEXT NOT NULL REFERENCES `oauthClient`(`clientId`) ON DELETE CASCADE,
  `sessionId` TEXT REFERENCES `session`(`id`) ON DELETE SET NULL,
  `userId` TEXT NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
  `referenceId` TEXT,
  `authorizationCodeId` TEXT,
  `resources` TEXT,
  `requestedUserInfoClaims` TEXT,
  `expiresAt` TEXT NOT NULL,
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `revoked` TEXT,
  `rotatedAt` TEXT,
  `rotationReplayResponse` TEXT,
  `rotationReplayExpiresAt` TEXT,
  `authTime` TEXT,
  `confirmation` TEXT,
  `scopes` TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS `oauthRefreshToken_clientId_idx` ON `oauthRefreshToken` (`clientId`);
CREATE INDEX IF NOT EXISTS `oauthRefreshToken_sessionId_idx` ON `oauthRefreshToken` (`sessionId`);
CREATE INDEX IF NOT EXISTS `oauthRefreshToken_userId_idx` ON `oauthRefreshToken` (`userId`);
CREATE INDEX IF NOT EXISTS `oauthRefreshToken_authorizationCodeId_idx` ON `oauthRefreshToken` (`authorizationCodeId`);

CREATE TABLE IF NOT EXISTS `oauthAccessToken` (
  `id` TEXT PRIMARY KEY,
  `token` TEXT NOT NULL UNIQUE,
  `clientId` TEXT NOT NULL REFERENCES `oauthClient`(`clientId`) ON DELETE CASCADE,
  `sessionId` TEXT REFERENCES `session`(`id`) ON DELETE SET NULL,
  `userId` TEXT REFERENCES `user`(`id`) ON DELETE CASCADE,
  `referenceId` TEXT,
  `authorizationCodeId` TEXT,
  `resources` TEXT,
  `requestedUserInfoClaims` TEXT,
  `refreshId` TEXT REFERENCES `oauthRefreshToken`(`id`) ON DELETE CASCADE,
  `expiresAt` TEXT NOT NULL,
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `revoked` TEXT,
  `confirmation` TEXT,
  `scopes` TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS `oauthAccessToken_clientId_idx` ON `oauthAccessToken` (`clientId`);
CREATE INDEX IF NOT EXISTS `oauthAccessToken_sessionId_idx` ON `oauthAccessToken` (`sessionId`);
CREATE INDEX IF NOT EXISTS `oauthAccessToken_userId_idx` ON `oauthAccessToken` (`userId`);
CREATE INDEX IF NOT EXISTS `oauthAccessToken_authorizationCodeId_idx` ON `oauthAccessToken` (`authorizationCodeId`);
CREATE INDEX IF NOT EXISTS `oauthAccessToken_refreshId_idx` ON `oauthAccessToken` (`refreshId`);

CREATE TABLE IF NOT EXISTS `oauthConsent` (
  `id` TEXT PRIMARY KEY,
  `clientId` TEXT NOT NULL REFERENCES `oauthClient`(`clientId`) ON DELETE CASCADE,
  `userId` TEXT REFERENCES `user`(`id`) ON DELETE CASCADE,
  `referenceId` TEXT,
  `resources` TEXT,
  `requestedUserInfoClaims` TEXT,
  `scopes` TEXT NOT NULL,
  `createdAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  `updatedAt` TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS `oauthConsent_clientId_idx` ON `oauthConsent` (`clientId`);
CREATE INDEX IF NOT EXISTS `oauthConsent_userId_idx` ON `oauthConsent` (`userId`);

CREATE TABLE IF NOT EXISTS `oauthClientAssertion` (
  `id` TEXT PRIMARY KEY,
  `expiresAt` TEXT NOT NULL
);
