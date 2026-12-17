import { betterAuth } from "better-auth";
import { buildAuthOptions } from "./auth-options";

// Used only by `npm run auth:generate` to print the SQL for D1. The CLI never
// opens a database, and the real D1 binding only exists inside the Worker, so
// the placeholder here is deliberately not a live connection.
export const auth = betterAuth(
  buildAuthOptions({
    database: undefined as unknown as D1Database,
    secret: "schema-generation-placeholder-not-a-real-secret",
    baseURL: "http://127.0.0.1:8788",
  }),
);
