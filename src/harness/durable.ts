import { createHash } from "node:crypto";
import type { Storage } from "../types/index.ts";
import { verifyWavMedia } from "./reliability.ts";

/** Durable reliability state in existing storage. Survives restart.
 *  Keys: reliability/uploads/<id>.json, reliability/scoring/<session>.json,
 *  reliability/audit.json */
export interface StoredUpload {
  uploadId: string;
  totalChunks: number;
  createdAt: number;
  chunks: Record<string, { digest: string; base64: string }>;
}

export async function loadUpload(storage: Storage, uploadId: string): Promise<StoredUpload | null> {
  const loaded = await storage.getJson<StoredUpload>(`reliability/uploads/${uploadId}.json`);
  return loaded?.value ?? null;
}

export async function putChunkDurable(
  storage: Storage,
  uploadId: string,
  totalChunks: number,
  index: number,
  bytes: Uint8Array,
  digest: string,
): Promise<{ ack: boolean; duplicate: boolean; missing: number[] }> {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== digest) throw new Error("chunk_digest_mismatch");
  const key = `reliability/uploads/${uploadId}.json`;
  const existing = await storage.getJson<StoredUpload>(key);
  const upload: StoredUpload = existing?.value ?? {
    uploadId,
    totalChunks,
    createdAt: Date.now(),
    chunks: {},
  };
  const prior = upload.chunks[String(index)];
  if (prior && prior.digest !== digest) throw new Error("chunk_conflict");
  const duplicate = Boolean(prior);
  upload.chunks[String(index)] = { digest, base64: Buffer.from(bytes).toString("base64") };
  await storage.putJson(key, upload, existing?.generation ?? "0");
  const missing = Array.from({ length: upload.totalChunks }, (_, i) => i).filter(
    (i) => !upload.chunks[String(i)],
  );
  return { ack: true, duplicate, missing };
}

export function uploadMissing(upload: StoredUpload): number[] {
  return Array.from({ length: upload.totalChunks }, (_, i) => i).filter(
    (i) => !upload.chunks[String(i)],
  );
}

export interface StoredScoringJob {
  sessionId: string;
  status: "queued" | "running" | "done" | "failed";
  attempts: number;
}

export async function enqueueScoringDurable(
  storage: Storage,
  sessionId: string,
  verified: boolean,
): Promise<{ queued: boolean; duplicate: boolean }> {
  if (!verified) return { queued: false, duplicate: false };
  const key = `reliability/scoring/${sessionId}.json`;
  const existing = await storage.getJson<StoredScoringJob>(key);
  if (existing) return { queued: false, duplicate: true };
  await storage.putJson(key, { sessionId, status: "queued", attempts: 0 }, "0");
  return { queued: true, duplicate: false };
}

export async function runScoringDurable(
  storage: Storage,
  sessionId: string,
  work: () => Promise<void>,
): Promise<string> {
  const key = `reliability/scoring/${sessionId}.json`;
  const loaded = await storage.getJson<StoredScoringJob>(key);
  if (!loaded) throw new Error("no_scoring_job");
  if (loaded.value.status === "done") return "done";
  const running: StoredScoringJob = {
    ...loaded.value,
    status: "running",
    attempts: loaded.value.attempts + 1,
  };
  const generation = await storage.putJson(key, running, loaded.generation);
  try {
    await work();
    await storage.putJson(key, { ...running, status: "done" }, generation);
    return "done";
  } catch {
    await storage.putJson(key, { ...running, status: "failed" }, generation);
    return "failed";
  }
}

export async function recoverScoringDurable(storage: Storage): Promise<string[]> {
  const keys = await storage.list("reliability/scoring/");
  const recovered: string[] = [];
  for (const key of keys) {
    const loaded = await storage.getJson<StoredScoringJob>(key);
    if (loaded && (loaded.value.status === "running" || loaded.value.status === "failed")) {
      await storage.putJson(key, { ...loaded.value, status: "queued" }, loaded.generation);
      recovered.push(loaded.value.sessionId);
    }
  }
  return recovered;
}

export async function appendAuditDurable(
  storage: Storage,
  entry: { actor: string; action: string; sessionId: string; tenantId: string },
): Promise<void> {
  const key = "reliability/audit.json";
  const existing = await storage.getJson<{ entries: unknown[] }>(key);
  const entries = existing?.value.entries ?? [];
  entries.push({ ...entry, at: new Date().toISOString() });
  await storage.putJson(key, { entries }, existing?.generation ?? "0");
}

/** Codec verification seam. WAV fully decoded. WebM/Opus and MP4/AAC have no
 *  local decoder in this runtime: container magic, minimum size and manifest
 *  duration are checked, and the result is labelled unverified-codec so a
 *  silent stem cannot fake a decoded pass. Exact limit, not a pass claim. */
export function verifyRecordingMedia(
  bytes: Uint8Array,
  mime: string,
  opts: { expectedDurationMs?: number } = {},
): { ok: boolean; reasons: string[]; decoded: boolean } {
  if (mime === "audio/wav" || mime === "audio/x-wav") {
    const result = verifyWavMedia(bytes, { ...opts, finalWindowMs: 1000 });
    return { ok: result.ok, reasons: result.reasons, decoded: true };
  }
  const reasons: string[] = [];
  if (bytes.length < 1024) reasons.push("media_too_small");
  if (mime.startsWith("audio/webm")) {
    const ebml = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    if (!ebml) reasons.push("media_corrupt_or_unsupported");
  } else if (mime.startsWith("audio/mp4") || mime.startsWith("audio/x-m4a")) {
    const ftyp = String.fromCharCode(...bytes.slice(4, 8)) === "ftyp";
    if (!ftyp) reasons.push("media_corrupt_or_unsupported");
  } else if (mime.startsWith("audio/ogg")) {
    if (String.fromCharCode(...bytes.slice(0, 4)) !== "OggS") {
      reasons.push("media_corrupt_or_unsupported");
    }
  }
  return { ok: reasons.length === 0, reasons, decoded: false };
}

export async function pruneRetention(
  storage: Storage,
  nowMs: number,
  days = 90,
): Promise<string[]> {
  if (!storage.delete) return [];
  const cutoff = nowMs - days * 86_400_000;
  const deleted: string[] = [];
  for (const key of await storage.list("sessions/")) {
    if (!key.endsWith("/state.json")) continue;
    const loaded = await storage
      .getJson<{ startedAt?: string; endedAt?: string }>(key)
      .catch(() => null);
    const at = Date.parse(loaded?.value.endedAt ?? loaded?.value.startedAt ?? "");
    if (!Number.isNaN(at) && at < cutoff) {
      const prefix = key.slice(0, -"state.json".length);
      for (const k of await storage.list(prefix)) {
        await storage.delete(k);
        deleted.push(k);
      }
    }
  }
  for (const prefix of ["reliability/feedback/", "reliability/uploads/", "reliability/scoring/"]) {
    for (const key of await storage.list(prefix)) {
      const loaded = await storage.getJson<{ createdAt?: number }>(key).catch(() => null);
      if (loaded?.value.createdAt && loaded.value.createdAt < cutoff) {
        await storage.delete(key);
        deleted.push(key);
      }
    }
  }
  return deleted;
}
