import { createHash } from "node:crypto";
import { PreconditionFailed, type Storage } from "../types/index.ts";
import { verifyWavMedia } from "./reliability.ts";

/** Durable reliability state in existing storage. Survives restart.
 *  Keys: reliability/uploads/<id>.json, reliability/scoring/<session>.json,
 *  reliability/audit.json */
const DAY_MS = 86_400_000;

async function update<T>(
  storage: Storage,
  key: string,
  change: (value: T | null) => T | null,
): Promise<T | null> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const loaded = await storage.getJson<T>(key);
    const next = change(loaded?.value ?? null);
    if (next === null) return loaded?.value ?? null;
    try {
      await storage.putJson(key, next, loaded?.generation ?? "0");
      return next;
    } catch (error) {
      if (!(error instanceof PreconditionFailed)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 40 * 2 ** attempt));
    }
  }
  throw new PreconditionFailed(`${key}: still changing after 6 attempts`);
}

interface StoredPart {
  key: string;
  digest: string;
}

export interface StoredUpload {
  uploadId: string;
  totalChunks: number;
  createdAt: number;
  chunks: Record<string, StoredPart>;
}

const UPLOADS = "reliability/uploads/";
const PART_NAME = /^(\d+)\.(\d+)\.([0-9a-f]{64})\.(\d+)\.part$/;

function parsePart(name: string) {
  const match = PART_NAME.exec(name);
  if (!match) return null;
  const [, index, total, digest, createdAt] = match as unknown as string[];
  return {
    index: Number(index),
    total: Number(total),
    digest: digest as string,
    createdAt: Number(createdAt),
  };
}

export async function loadUpload(storage: Storage, uploadId: string): Promise<StoredUpload | null> {
  const prefix = `${UPLOADS}${uploadId}/`;
  let upload: StoredUpload | null = null;
  for (const key of await storage.list(prefix)) {
    const part = parsePart(key.slice(prefix.length));
    if (!part) continue;
    upload ??= { uploadId, totalChunks: part.total, createdAt: part.createdAt, chunks: {} };
    upload.createdAt = Math.min(upload.createdAt, part.createdAt);
    upload.chunks[String(part.index)] ??= { key, digest: part.digest };
  }
  return upload;
}

export async function putChunkDurable(
  storage: Storage,
  uploadId: string,
  totalChunks: number,
  index: number,
  bytes: Uint8Array,
  digest: string,
  now = Date.now(),
): Promise<{ ack: boolean; duplicate: boolean; missing: number[] }> {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== digest) throw new Error("chunk_digest_mismatch");
  const known = await loadUpload(storage, uploadId);
  if (known && known.totalChunks !== totalChunks) throw new Error("chunk_total_changed");
  const prior = known?.chunks[String(index)];
  if (prior && prior.digest !== digest) throw new Error("chunk_conflict");
  if (prior && known) return { ack: true, duplicate: true, missing: uploadMissing(known) };
  const key = `${UPLOADS}${uploadId}/${index}.${totalChunks}.${digest}.${now}.part`;
  await storage.put(key, bytes, "application/octet-stream");
  const chunks = { ...known?.chunks, [String(index)]: { key, digest } };
  const missing = uploadMissing({ uploadId, totalChunks, createdAt: now, chunks });
  return { ack: true, duplicate: false, missing };
}

export function uploadMissing(upload: StoredUpload): number[] {
  return Array.from({ length: upload.totalChunks }, (_, i) => i).filter(
    (i) => !upload.chunks[String(i)],
  );
}

export async function assembleUpload(
  storage: Storage,
  uploadId: string,
): Promise<{ bytes: Uint8Array } | { missing: number[] } | null> {
  if (!storage.read) return null;
  const upload = await loadUpload(storage, uploadId);
  if (!upload) return null;
  const missing = uploadMissing(upload);
  if (missing.length > 0) return { missing };
  const parts: Uint8Array[] = [];
  for (let i = 0; i < upload.totalChunks; i++) {
    const stored = upload.chunks[String(i)];
    const part = stored ? await storage.read(stored.key) : null;
    const digest = part && createHash("sha256").update(part.bytes).digest("hex");
    if (!part || digest !== stored?.digest) missing.push(i);
    else parts.push(part.bytes);
  }
  if (missing.length > 0) return { missing };
  return { bytes: new Uint8Array(Buffer.concat(parts)) };
}

export async function discardUpload(storage: Storage, uploadId: string): Promise<void> {
  for (const key of await storage.list(`${UPLOADS}${uploadId}/`)) await storage.delete?.(key);
}

export interface StoredScoringJob {
  sessionId: string;
  status: "queued" | "running" | "done" | "failed";
  attempts: number;
  createdAt?: number;
  updatedAt?: number;
  leaseUntil?: number;
  lastError?: string;
}

export const SCORING_LEASE_MS = 180_000;
export const SCORING_MAX_ATTEMPTS = 5;
const scoringKey = (sessionId: string) => `reliability/scoring/${sessionId}.json`;

export async function enqueueScoringDurable(
  storage: Storage,
  sessionId: string,
  verified: boolean,
  now = Date.now(),
): Promise<{ queued: boolean; duplicate: boolean }> {
  if (!verified) return { queued: false, duplicate: false };
  const job: StoredScoringJob = {
    sessionId,
    status: "queued",
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await storage.putJson(scoringKey(sessionId), job, "0");
    return { queued: true, duplicate: false };
  } catch (error) {
    if (error instanceof PreconditionFailed) return { queued: false, duplicate: true };
    throw error;
  }
}

export async function requeueScoringDurable(
  storage: Storage,
  sessionId: string,
  now = Date.now(),
): Promise<void> {
  await update<StoredScoringJob>(storage, scoringKey(sessionId), (job) =>
    job?.status === "running" && (job.leaseUntil ?? 0) > now
      ? null
      : {
          sessionId,
          status: "queued",
          attempts: 0,
          createdAt: job?.createdAt ?? now,
          updatedAt: now,
        },
  );
}

export async function runScoringDurable(
  storage: Storage,
  sessionId: string,
  work: () => Promise<void>,
  now: () => number = Date.now,
): Promise<StoredScoringJob["status"]> {
  const key = scoringKey(sessionId);
  const loaded = await storage.getJson<StoredScoringJob>(key);
  if (!loaded) throw new Error("no_scoring_job");
  const job = loaded.value;
  if (job.status === "done") return "done";
  if (job.status === "running" && (job.leaseUntil ?? 0) > now()) return "running";
  if (job.attempts >= SCORING_MAX_ATTEMPTS) return "failed";
  const claimed: StoredScoringJob = {
    ...job,
    status: "running",
    attempts: job.attempts + 1,
    updatedAt: now(),
    leaseUntil: now() + SCORING_LEASE_MS,
  };
  let generation: string;
  try {
    generation = await storage.putJson(key, claimed, loaded.generation);
  } catch (error) {
    if (error instanceof PreconditionFailed) return "running";
    throw error;
  }
  let result: StoredScoringJob;
  try {
    await work();
    result = { ...claimed, status: "done", updatedAt: now(), leaseUntil: 0 };
  } catch (error) {
    result = {
      ...claimed,
      status: "failed",
      updatedAt: now(),
      leaseUntil: 0,
      lastError: (error instanceof Error ? error.message : String(error)).slice(0, 200),
    };
  }
  await storage.putJson(key, result, generation).catch((error: unknown) => {
    if (!(error instanceof PreconditionFailed)) throw error;
  });
  return result.status;
}

export function scoringDue(job: StoredScoringJob, now: number): boolean {
  if (job.status === "done" || job.attempts >= SCORING_MAX_ATTEMPTS) return false;
  if (job.status === "running") return (job.leaseUntil ?? 0) <= now;
  if (job.status === "queued") return now - (job.updatedAt ?? 0) >= 30_000;
  return now - (job.updatedAt ?? 0) >= 30_000 * 2 ** Math.max(0, job.attempts - 1);
}

export async function recoverScoringDurable(
  storage: Storage,
  now = Date.now(),
  force = false,
  settled = new Set<string>(),
): Promise<string[]> {
  const recovered: string[] = [];
  for (const key of await storage.list("reliability/scoring/")) {
    if (settled.has(key)) continue;
    const loaded = await storage.getJson<StoredScoringJob>(key);
    if (loaded?.value.status === "done") settled.add(key);
    if (!loaded || loaded.value.status === "done") continue;
    const live = loaded.value.status === "running" && (loaded.value.leaseUntil ?? 0) > now;
    if (live || !(force || scoringDue(loaded.value, now))) continue;
    const job: StoredScoringJob = {
      ...loaded.value,
      status: "queued",
      updatedAt: now,
      ...(force ? { attempts: 0 } : {}),
    };
    try {
      await storage.putJson(key, job, loaded.generation);
      recovered.push(job.sessionId);
    } catch (error) {
      if (!(error instanceof PreconditionFailed)) throw error;
    }
  }
  return recovered;
}

export interface AuditRecord {
  actor: string;
  action: string;
  sessionId: string;
  tenantId: string;
  at: string;
  detail?: string;
}

const auditQueues = new WeakMap<Storage, { waiting: AuditRecord[]; flush: Promise<void> | null }>();

export function appendAuditDurable(
  storage: Storage,
  entry: Omit<AuditRecord, "at">,
  now = Date.now(),
): Promise<void> {
  const queue = auditQueues.get(storage) ?? { waiting: [], flush: null };
  auditQueues.set(storage, queue);
  queue.waiting.push({ ...entry, at: new Date(now).toISOString() });
  const previous = queue.flush ?? Promise.resolve();
  const mine = previous
    .catch(() => undefined)
    .then(async () => {
      if (queue.waiting.length === 0) return;
      const batch = queue.waiting.splice(0);
      try {
        await update<{ entries: AuditRecord[] }>(storage, "reliability/audit.json", (current) => ({
          entries: [...(current?.entries ?? []), ...batch],
        }));
      } catch (error) {
        queue.waiting.unshift(...batch);
        throw error;
      }
    });
  queue.flush = mine;
  return mine;
}

export interface FinalClaim {
  sessionId: string;
  createdAt: number;
}

export function sameNameKey(scope: string, name: string): string {
  return `${scope}\n${name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()}`;
}

function finalKey(scope: string, name: string, kind = "finals"): string {
  const digest = createHash("sha256").update(sameNameKey(scope, name)).digest("hex");
  return `reliability/${kind}/${digest}.json`;
}

export async function finalClaim(
  storage: Storage,
  scope: string,
  name: string,
): Promise<FinalClaim | null> {
  return (await storage.getJson<FinalClaim>(finalKey(scope, name)))?.value ?? null;
}

export async function countStart(
  storage: Storage,
  scope: string,
  name: string,
  sessionId: string,
  now = Date.now(),
): Promise<number> {
  const saved = await update<{ starts: number; sessionId: string; createdAt: number }>(
    storage,
    finalKey(scope, name, "starts"),
    (current) => ({ starts: (current?.starts ?? 0) + 1, sessionId, createdAt: now }),
  );
  return saved?.starts ?? 1;
}

export async function claimFinal(
  storage: Storage,
  scope: string,
  name: string,
  sessionId: string,
  now = Date.now(),
): Promise<boolean> {
  try {
    await storage.putJson(finalKey(scope, name), { sessionId, createdAt: now }, "0");
    return true;
  } catch (error) {
    if (!(error instanceof PreconditionFailed)) throw error;
    return (await finalClaim(storage, scope, name))?.sessionId === sessionId;
  }
}

export async function releaseFinal(storage: Storage, scope: string, name: string): Promise<void> {
  await storage.delete?.(finalKey(scope, name));
}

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
  const cutoff = nowMs - days * DAY_MS;
  const deleted: string[] = [];
  const remove = async (key: string) => {
    await storage.delete?.(key);
    deleted.push(key);
  };
  const live = new Set<string>();
  const bySession = new Map<string, string[]>();
  for (const key of await storage.list("sessions/")) {
    const id = key.split("/")[1] ?? "";
    bySession.set(id, [...(bySession.get(id) ?? []), key]);
  }
  for (const [id, keys] of bySession) {
    const stateKey = `sessions/${id}/state.json`;
    const state = keys.includes(stateKey)
      ? await storage.getJson<{ startedAt?: string; endedAt?: string }>(stateKey).catch(() => null)
      : null;
    const at = Date.parse(state?.value.endedAt ?? state?.value.startedAt ?? "");
    if (state && !(at < cutoff)) {
      live.add(id);
      continue;
    }
    if (!state && keys.includes(stateKey)) {
      live.add(id);
      continue;
    }
    for (const key of keys) if (key !== stateKey) await remove(key);
    if (keys.includes(stateKey)) await remove(stateKey);
  }
  for (const prefix of [
    "reliability/feedback/",
    "reliability/scoring/",
    "reliability/finals/",
    "reliability/starts/",
  ]) {
    for (const key of await storage.list(prefix)) {
      const loaded = await storage
        .getJson<{ createdAt?: number; sessionId?: string }>(key)
        .catch(() => null);
      if (!loaded) continue;
      const { createdAt, sessionId } = loaded.value;
      const age = nowMs - (createdAt ?? 0);
      const orphan = age > DAY_MS && !live.has(sessionId ?? "");
      if (orphan || (createdAt ?? nowMs) < cutoff) await remove(key);
    }
  }
  const abandoned = Math.max(cutoff, nowMs - 2 * DAY_MS);
  for (const key of await storage.list(UPLOADS)) {
    const part = parsePart(key.slice(key.lastIndexOf("/") + 1));
    if (!part || part.createdAt < abandoned) await remove(key);
  }
  await update<{ entries: AuditRecord[] }>(storage, "reliability/audit.json", (current) => {
    const entries = current?.entries.filter((entry) => !(Date.parse(entry.at) < cutoff)) ?? [];
    return current && entries.length < current.entries.length ? { entries } : null;
  });
  return deleted;
}
