import { z } from "zod";

import { loadConfig, type AppConfig } from "../shared/config.js";

/**
 * The API's own settings, on top of the ones every process shares. The
 * secret and the two passwords have no default in the code: they come from
 * the environment (compose reads the development values from .env.example,
 * and a .env overrides them), so nothing secret is written in the code.
 */
const notSet = "is not set (copy .env.example to .env, or set it in the environment)";

const apiEnvSchema = z.object({
  /** Signs the login tokens (ADR-013). Anyone holding it can make an admin token. */
  JWT_SECRET: z.string({ required_error: notSet }).min(32, "must be at least 32 characters"),
  ADMIN_USERNAME: z.string().min(1).default("admin"),
  ADMIN_PASSWORD: z.string({ required_error: notSet }).min(8, "must be at least 8 characters"),
  VIEWER_USERNAME: z.string().min(1).default("viewer"),
  VIEWER_PASSWORD: z.string({ required_error: notSet }).min(8, "must be at least 8 characters"),
  /** Send the login cookie over HTTPS only. Off by default: the local stack is plain http://localhost. */
  COOKIE_SECURE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
});

export type ApiConfig = AppConfig & z.infer<typeof apiEnvSchema>;

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const shared = loadConfig(env);
  const result = apiEnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ");
    throw new Error(`Invalid API configuration: ${problems}`);
  }
  if (result.data.ADMIN_USERNAME === result.data.VIEWER_USERNAME) {
    throw new Error("Invalid API configuration: ADMIN_USERNAME and VIEWER_USERNAME must differ");
  }
  return { ...shared, ...result.data };
}
