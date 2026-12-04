import { randomBytes } from "node:crypto";

import { z } from "zod";

import { loadConfig, type AppConfig } from "../shared/config.js";
import type { Logger } from "../shared/logger.js";

/**
 * The API's own settings, on top of the ones every process shares.
 *
 * ADR-019: no secret is written anywhere in the repository, and one command
 * still starts everything. The token secret and the two passwords come from
 * the environment (.env.example lists their names with empty values; your own
 * .env, git-ignored, wins). Empty or missing, the API makes its own at
 * start-up: a random token secret (never logged) and random passwords
 * (printed once in the API's log, so you can sign in). Generated values change
 * at every start: everyone is signed out, and the passwords are new.
 */

/** .env.example lists the names with empty values: empty counts as not set. */
const emptyIsUnset = (value: unknown) => (value === "" ? undefined : value);

const apiEnvSchema = z.object({
  /** Signs the login tokens (ADR-013). Anyone holding it can make an admin token. */
  JWT_SECRET: z.preprocess(emptyIsUnset, z.string().min(32, "must be at least 32 characters (or leave it empty: a random one is made at start-up)").optional()),
  ADMIN_USERNAME: z.string().min(1).default("admin"),
  ADMIN_PASSWORD: z.preprocess(emptyIsUnset, z.string().min(8, "must be at least 8 characters (or leave it empty: a random one is made and logged at start-up)").optional()),
  VIEWER_USERNAME: z.string().min(1).default("viewer"),
  VIEWER_PASSWORD: z.preprocess(emptyIsUnset, z.string().min(8, "must be at least 8 characters (or leave it empty: a random one is made and logged at start-up)").optional()),
  /** Send the login cookie over HTTPS only. Off by default: the local stack is plain http://localhost. */
  COOKIE_SECURE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
});

/** Which secrets the API made itself at this start (true) rather than read from the environment. */
export interface GeneratedSecrets {
  jwtSecret: boolean;
  adminPassword: boolean;
  viewerPassword: boolean;
}

export type ApiConfig = AppConfig & {
  JWT_SECRET: string;
  ADMIN_USERNAME: string;
  ADMIN_PASSWORD: string;
  VIEWER_USERNAME: string;
  VIEWER_PASSWORD: string;
  COOKIE_SECURE: boolean;
  generated: GeneratedSecrets;
};

/** Random bytes as URL-safe text: 48 bytes make a 64-character secret, 18 bytes a 24-character password. */
export function randomToken(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env, generate: (bytes: number) => string = randomToken): ApiConfig {
  const shared = loadConfig(env);
  const result = apiEnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ");
    throw new Error(`Invalid API configuration: ${problems}`);
  }
  const data = result.data;
  if (data.ADMIN_USERNAME === data.VIEWER_USERNAME) {
    throw new Error("Invalid API configuration: ADMIN_USERNAME and VIEWER_USERNAME must differ");
  }
  return {
    ...shared,
    ...data,
    // Values set in the environment always win; only empty ones are made here.
    JWT_SECRET: data.JWT_SECRET ?? generate(48),
    ADMIN_PASSWORD: data.ADMIN_PASSWORD ?? generate(18),
    VIEWER_PASSWORD: data.VIEWER_PASSWORD ?? generate(18),
    generated: {
      jwtSecret: data.JWT_SECRET === undefined,
      adminPassword: data.ADMIN_PASSWORD === undefined,
      viewerPassword: data.VIEWER_PASSWORD === undefined,
    },
  };
}

/**
 * Says at start-up where the secret and the passwords came from. Called once,
 * so a generated password appears exactly once in the log: there, and nowhere
 * else, which is how you sign in without a .env. The secret is never logged,
 * generated or not.
 */
export function logSecretsOrigin(config: ApiConfig, log: Pick<Logger, "info" | "warn">): void {
  if (config.generated.jwtSecret) {
    log.warn("JWT_SECRET is empty: a random secret was generated for this run (not logged); tokens stop working when the API restarts. Set JWT_SECRET in .env to keep one.");
  } else {
    log.info("JWT_SECRET: set in the environment");
  }
  const accounts = [
    { role: "admin", key: "ADMIN_PASSWORD", username: config.ADMIN_USERNAME, password: config.ADMIN_PASSWORD, generated: config.generated.adminPassword },
    { role: "viewer", key: "VIEWER_PASSWORD", username: config.VIEWER_USERNAME, password: config.VIEWER_PASSWORD, generated: config.generated.viewerPassword },
  ];
  for (const account of accounts) {
    if (account.generated) {
      log.warn(`${account.role} password (generated, set ${account.key} in .env to choose your own): ${account.password}`, { username: account.username, changes: "at every start" });
    } else {
      log.info(`${account.role} password: set in the environment`, { username: account.username });
    }
  }
}
