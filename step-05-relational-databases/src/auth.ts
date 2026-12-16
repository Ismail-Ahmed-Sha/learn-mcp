import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { buildAuthOptions } from "./auth-options";

// The base URL is the Worker's public origin. Locally it comes from .dev.vars;
// the fallback keeps `npm run dev` on the port the scripts expect.
export const baseURL = (env.BETTER_AUTH_URL ?? "http://127.0.0.1:8788").replace(/\/$/, "");

if (!env.BETTER_AUTH_SECRET) {
  throw new Error("BETTER_AUTH_SECRET is missing. Add it to .dev.vars for local work.");
}

export const auth = betterAuth(
  buildAuthOptions({
    database: env.AUTH_DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL,
  }),
);
