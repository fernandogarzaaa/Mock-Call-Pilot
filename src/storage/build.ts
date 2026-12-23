import { randomBytes } from "node:crypto";
import { ConfigError, type Storage } from "../types/index.ts";
import { FsStorage } from "./fs.ts";
import { GcsStorage } from "./gcs.ts";
import { R2Storage } from "./r2.ts";

export type Env = Record<string, string | undefined>;

export function requireEnv(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new ConfigError([`env.${name}: not set`]);
  return value;
}

export async function buildStorage(env: Env): Promise<Storage> {
  if (env.STORAGE === "r2") {
    const { AwsClient } = await import("aws4fetch");
    const client = new AwsClient({
      accessKeyId: requireEnv(env, "R2_ACCESS_KEY_ID"),
      secretAccessKey: requireEnv(env, "R2_SECRET_ACCESS_KEY"),
      service: "s3",
      region: "auto",
      retries: 5,
      initRetryMs: 250,
    });
    const endpoint = `https://${requireEnv(env, "R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`;
    return new R2Storage(client, endpoint, requireEnv(env, "R2_BUCKET"));
  }
  if ((env.STORAGE ?? "fs") === "gcs") {
    const { Storage: CloudStorage } = await import("@google-cloud/storage");
    return new GcsStorage(new CloudStorage().bucket(requireEnv(env, "BUCKET")));
  }
  // Signed fs URLs only need to survive one process, so a random secret is fine without one.
  const secret = env.URL_SIGNING_SECRET || randomBytes(32).toString("hex");
  return new FsStorage(env.STORAGE_DIR || "./.data", secret);
}
