import {
  betterAuth,
  type GenericEndpointContext,
  type Session,
  type User,
} from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { fetchClientMetadataResource } from "./oauth-network";

export interface AuthDeps {
  database: D1Database;
  secret: string;
  baseURL: string;
}

type MembershipRow = { organizationId?: string | null; role?: string | null };

/**
 * Builds the Better Auth options. Kept as a function so the Worker can pass the
 * D1 binding and secret, and the schema CLI can import the same plugin list
 * without touching Worker-only modules.
 */
export function buildAuthOptions({ database, secret, baseURL }: AuthDeps) {
  const resource = `${baseURL.replace(/\/$/, "")}/mcp`;

  return {
    appName: "learn-mcp-step-04",
    baseURL,
    secret,
    database,
    trustedOrigins: [baseURL],
    // Email and password is on so the step can be tested without a browser.
    // The primary client path stays OAuth through Claude and ChatGPT.
    emailAndPassword: { enabled: true, minPasswordLength: 8 },
    // Session JWTs share the access tokens' signing key, so the resource server
    // must never accept them. Disabling /token removes the easy way to mint one.
    disabledPaths: ["/token"],
    databaseHooks: {
      user: {
        create: {
          after: async (user: User & Record<string, unknown>, ctx: GenericEndpointContext | null) => {
            const adapter = ctx?.context.adapter;
            if (!adapter) return;

            // Every user belongs to a company. A new user gets a personal one
            // and is its admin, so the notes server has a tenant from call one.
            // The adapter assigns the ID, so the member row uses the ID the
            // organization row actually received.
            const organization = (await adapter.create({
              model: "organization",
              data: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${crypto.randomUUID().slice(0, 8)}`,
                createdAt: new Date(),
              },
            })) as { id: string };

            await adapter.create({
              model: "member",
              data: {
                organizationId: organization.id,
                userId: user.id,
                role: "admin",
                createdAt: new Date(),
              },
            });
          },
        },
      },
      session: {
        create: {
          before: async (session: Session & Record<string, unknown>, ctx: GenericEndpointContext | null) => {
            const adapter = ctx?.context.adapter;
            if (!adapter) return;

            // Pin the session to a company on every sign-in. The company in a
            // token always comes from the session, never from tool input.
            const memberships = (await adapter.findMany({
              model: "member",
              where: [{ field: "userId", value: session.userId }],
              limit: 1,
            })) as MembershipRow[];
            const organizationId = memberships[0]?.organizationId;
            if (!organizationId) return;
            return { data: { ...session, activeOrganizationId: organizationId } };
          },
        },
      },
    },
    plugins: [
      // The JWT plugin supplies the access-token signing key and /jwks. The
      // session-cookie JWT header is off because only access tokens are used
      // to call /mcp.
      jwt({ disableSettingJwtHeader: true }),
      organization(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource,
        // Role is deliberately not a claim: it is re-read from the membership
        // table on every request. Only the company (tenant) is pinned here.
        extensions: [
          {
            claims: {
              accessToken: async (input) => {
                if (!input.sessionId) return {};
                const session = (await input.ctx.context.adapter.findOne({
                  model: "session",
                  where: [{ field: "id", value: input.sessionId }],
                })) as { userId?: string; activeOrganizationId?: string | null } | null;

                // A new user's session can be created before the user hook has
                // added them to their personal company, so the session field can
                // still be empty at first sign-in. Fall back to the membership
                // row; the company still comes from the database, never input.
                let organizationId = session?.activeOrganizationId ?? null;
                if (!organizationId && session?.userId) {
                  const memberships = (await input.ctx.context.adapter.findMany({
                    model: "member",
                    where: [{ field: "userId", value: session.userId }],
                    limit: 1,
                  })) as Array<{ organizationId?: string | null }>;
                  organizationId = memberships[0]?.organizationId ?? null;
                }

                return organizationId ? { org_id: organizationId } : {};
              },
            },
          },
        ],
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  };
}
