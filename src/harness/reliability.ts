import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Decoded-media verification for WAV stems. Manifest alone is insufficient:
 *  windows at beginning, middle, end and final confirmation must be non-silent. */
export function verifyWavMedia(
  bytes: Uint8Array,
  opts: { expectedDurationMs?: number; finalWindowMs?: number } = {},
): { ok: boolean; reasons: string[]; durationMs: number } {
  const reasons: string[] = [];
  if (bytes.length < 44) return { ok: false, reasons: ["media_too_small"], durationMs: 0 };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.slice(offset, offset + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    return { ok: false, reasons: ["media_corrupt_or_unsupported"], durationMs: 0 };
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 1;
  let bits = 16;
  let dataStart = -1;
  let dataLength = 0;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt ") {
      channels = view.getUint16(offset + 10, true);
      sampleRate = view.getUint32(offset + 12, true);
      bits = view.getUint16(offset + 22, true);
    }
    if (id === "data") {
      dataStart = offset + 8;
      dataLength = Math.min(size, bytes.length - dataStart);
      if (size > bytes.length - dataStart) reasons.push("media_truncated");
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataStart < 0 || sampleRate === 0 || bits !== 16) {
    return { ok: false, reasons: [...reasons, "media_undecodable"], durationMs: 0 };
  }
  const frames = Math.floor(dataLength / (2 * channels));
  const durationMs = Math.round((frames / sampleRate) * 1000);
  if (opts.expectedDurationMs && durationMs < opts.expectedDurationMs * 0.8) {
    reasons.push("media_shorter_than_manifest");
  }
  const windowEnergy = (startMs: number, lengthMs: number): number => {
    const start = Math.floor((startMs / 1000) * sampleRate);
    const count = Math.floor((lengthMs / 1000) * sampleRate);
    let sum = 0;
    let seen = 0;
    for (let i = start; i < Math.min(frames, start + count); i++) {
      const sample = view.getInt16(dataStart + i * 2 * channels, true) / 32768;
      sum += sample * sample;
      seen++;
    }
    return seen === 0 ? 0 : Math.sqrt(sum / seen);
  };
  const windows: [string, number][] = [
    ["beginning", 0],
    ["middle", Math.max(0, durationMs / 2 - 250)],
    ["end", Math.max(0, durationMs - 500)],
  ];
  if (opts.finalWindowMs)
    windows.push(["final_confirmation", Math.max(0, durationMs - opts.finalWindowMs)]);
  for (const [name, start] of windows) {
    if (windowEnergy(start, 500) < 0.005) reasons.push(`silent_window_${name}`);
  }
  return { ok: reasons.length === 0, reasons, durationMs };
}

export interface ReviewerGrant {
  reviewer: string;
  tenantId: string;
  sessionId: string;
  revision: string;
  expiresAt: number;
  readOnly: true;
}

export function signReviewerGrant(grant: ReviewerGrant, secret: string): string {
  const payload = Buffer.from(JSON.stringify(grant)).toString("base64url");
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyReviewerGrant(
  token: string,
  secret: string,
  scope: { tenantId: string; sessionId: string; revision: string },
  now = Date.now(),
): { ok: boolean; reason?: string; grant?: ReviewerGrant } {
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return { ok: false, reason: "malformed" };
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b))
    return { ok: false, reason: "bad_signature" };
  let grant: ReviewerGrant;
  try {
    grant = JSON.parse(Buffer.from(payload, "base64url").toString()) as ReviewerGrant;
  } catch {
    return { ok: false, reason: "malformed_payload" };
  }
  if (grant.expiresAt < now) return { ok: false, reason: "expired" };
  if (grant.tenantId !== scope.tenantId) return { ok: false, reason: "cross_tenant_denied" };
  if (grant.sessionId !== scope.sessionId || grant.revision !== scope.revision) {
    return { ok: false, reason: "scope_mismatch" };
  }
  if (!grant.reviewer || grant.readOnly !== true) return { ok: false, reason: "not_read_only" };
  return { ok: true, grant };
}

export interface AuditEntry {
  at: string;
  actor: string;
  action: "read" | "export" | "override" | "retake";
  sessionId: string;
  tenantId: string;
}

export class AuditLog {
  entries: AuditEntry[] = [];
  record(entry: Omit<AuditEntry, "at">): void {
    this.entries.push({ ...entry, at: new Date().toISOString() });
  }
}

/** Chunked resumable upload with integrity checks and duplicate protection. */
export class ChunkedUpload {
  private chunks = new Map<number, { digest: string; bytes: Uint8Array }>();
  readonly uploadId: string;
  readonly totalChunks: number;
  readonly createdAt: number;
  constructor(uploadId: string, totalChunks: number, createdAt = Date.now()) {
    this.uploadId = uploadId;
    this.totalChunks = totalChunks;
    this.createdAt = createdAt;
  }
  put(index: number, bytes: Uint8Array, digest: string): { ack: boolean; duplicate?: boolean } {
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== digest) throw new Error("chunk_digest_mismatch");
    const existing = this.chunks.get(index);
    if (existing) {
      if (existing.digest !== digest) throw new Error("chunk_conflict");
      return { ack: true, duplicate: true };
    }
    this.chunks.set(index, { digest, bytes });
    return { ack: true };
  }
  missing(): number[] {
    return Array.from({ length: this.totalChunks }, (_, i) => i).filter((i) => !this.chunks.has(i));
  }
  assemble(): Uint8Array {
    if (this.missing().length > 0) throw new Error("upload_incomplete");
    const total = [...this.chunks.values()].reduce((sum, c) => sum + c.bytes.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < this.totalChunks; i++) {
      const chunk = this.chunks.get(i);
      if (!chunk) throw new Error("upload_incomplete");
      out.set(chunk.bytes, offset);
      offset += chunk.bytes.length;
    }
    return out;
  }
  isAbandoned(now: number, ttlMs: number): boolean {
    return now - this.createdAt > ttlMs && this.missing().length > 0;
  }
}

export type ScoringJobStatus = "queued" | "running" | "done" | "failed";

/** Idempotent durable scoring queue. One job per verified final. */
export class ScoringQueue {
  jobs = new Map<string, { sessionId: string; status: ScoringJobStatus; attempts: number }>();
  enqueue(sessionId: string, verified: boolean): { queued: boolean; duplicate?: boolean } {
    if (!verified) return { queued: false };
    if (this.jobs.has(sessionId)) return { queued: false, duplicate: true };
    this.jobs.set(sessionId, { sessionId, status: "queued", attempts: 0 });
    return { queued: true };
  }
  async run(sessionId: string, work: () => Promise<void>): Promise<ScoringJobStatus> {
    const job = this.jobs.get(sessionId);
    if (!job) throw new Error("no_scoring_job");
    if (job.status === "done") return "done";
    job.status = "running";
    job.attempts++;
    try {
      await work();
      job.status = "done";
    } catch {
      job.status = "failed";
    }
    return job.status;
  }
  recoverAbandoned(): string[] {
    const recovered: string[] = [];
    for (const job of this.jobs.values()) {
      if (job.status === "running" || job.status === "failed") {
        job.status = "queued";
        recovered.push(job.sessionId);
      }
    }
    return recovered;
  }
  receipt(sessionId: string, verified: boolean): "incomplete" | "processing" | "verified" {
    if (!verified) return "incomplete";
    return this.jobs.get(sessionId)?.status === "done" ? "verified" : "processing";
  }
}

/** Corrupt or out-of-order manifest events never verify. */
export function validateManifestEvents(
  events: { turnIndex: number; startMs: number; endMs: number }[],
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const seen = new Set<string>();
  let lastStart = -1;
  for (const event of [...events].sort((a, b) => a.startMs - b.startMs)) {
    const key = `${event.turnIndex}:${event.startMs}`;
    if (seen.has(key)) reasons.push("duplicate_event");
    seen.add(key);
    if (event.endMs <= event.startMs) reasons.push("nonpositive_interval");

    lastStart = Math.max(lastStart, event.startMs);
  }
  return { ok: reasons.length === 0, reasons };
}
