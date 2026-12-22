import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AuditLog,
  ChunkedUpload,
  ScoringQueue,
  signReviewerGrant,
  validateManifestEvents,
  verifyReviewerGrant,
  verifyWavMedia,
} from "./reliability.ts";

function wav(seconds: number, silentTail = false): Uint8Array {
  const rate = 8000;
  const frames = rate * seconds;
  const data = new Uint8Array(44 + frames * 2);
  const view = new DataView(data.buffer);
  const writeTag = (offset: number, tag: string) => {
    for (let i = 0; i < 4; i++) data[offset + i] = tag.charCodeAt(i);
  };
  writeTag(0, "RIFF");
  view.setUint32(4, 36 + frames * 2, true);
  writeTag(8, "WAVE");
  writeTag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeTag(36, "data");
  view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) {
    const silent = silentTail && i > frames - rate;
    view.setInt16(44 + i * 2, silent ? 0 : Math.round(12000 * Math.sin(i / 10)), true);
  }
  return data;
}

describe("reliability gaps", () => {
  it("decoded media: non-silent windows pass, silent tail and corrupt fail", () => {
    expect(verifyWavMedia(wav(3), { finalWindowMs: 1000 }).ok).toBe(true);
    const silent = verifyWavMedia(wav(3, true), { finalWindowMs: 1000 });
    expect(silent.ok).toBe(false);
    expect(silent.reasons.join(" ")).toContain("silent_window");
    expect(verifyWavMedia(new Uint8Array([1, 2, 3])).ok).toBe(false);
    expect(verifyWavMedia(wav(1), { expectedDurationMs: 5000 }).reasons).toContain(
      "media_shorter_than_manifest",
    );
  });

  it("reviewer grant scope, expiry, cross-tenant denial, audit", () => {
    const grant = {
      reviewer: "Harold",
      tenantId: "rhino",
      sessionId: "s1",
      revision: "r1",
      expiresAt: Date.now() + 60_000,
      readOnly: true as const,
    };
    const token = signReviewerGrant(grant, "test-secret");
    const scope = { tenantId: "rhino", sessionId: "s1", revision: "r1" };
    expect(verifyReviewerGrant(token, "test-secret", scope).ok).toBe(true);
    expect(verifyReviewerGrant(token, "test-secret", { ...scope, tenantId: "other" }).reason).toBe(
      "cross_tenant_denied",
    );
    expect(verifyReviewerGrant(token, "wrong", scope).ok).toBe(false);
    const expired = signReviewerGrant({ ...grant, expiresAt: 1 }, "test-secret");
    expect(verifyReviewerGrant(expired, "test-secret", scope).reason).toBe("expired");
    const log = new AuditLog();
    log.record({ actor: "Harold", action: "read", sessionId: "s1", tenantId: "rhino" });
    expect(log.entries).toHaveLength(1);
  });

  it("chunked upload resume, duplicate, digest, abandoned", () => {
    const upload = new ChunkedUpload("u1", 2, 0);
    const a = new TextEncoder().encode("hello ");
    const b = new TextEncoder().encode("world");
    const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    expect(upload.put(1, b, digest(b)).ack).toBe(true);
    expect(upload.missing()).toEqual([0]);
    expect(upload.put(1, b, digest(b)).duplicate).toBe(true);
    expect(() => upload.put(0, a, "bad")).toThrow("chunk_digest_mismatch");
    upload.put(0, a, digest(a));
    expect(new TextDecoder().decode(upload.assemble())).toBe("hello world");
    expect(new ChunkedUpload("u2", 1, 0).isAbandoned(10_000, 5_000)).toBe(true);
  });

  it("scoring queue idempotent, crash recovery, receipts", async () => {
    const queue = new ScoringQueue();
    expect(queue.enqueue("s1", false).queued).toBe(false);
    expect(queue.receipt("s1", false)).toBe("incomplete");
    expect(queue.enqueue("s1", true).queued).toBe(true);
    expect(queue.enqueue("s1", true).duplicate).toBe(true);
    expect(
      await queue.run("s1", async () => {
        throw new Error("crash");
      }),
    ).toBe("failed");
    expect(queue.recoverAbandoned()).toEqual(["s1"]);
    expect(await queue.run("s1", async () => {})).toBe("done");
    expect(queue.receipt("s1", true)).toBe("verified");
  });

  it("corrupt manifest events rejected", () => {
    expect(
      validateManifestEvents([
        { turnIndex: 1, startMs: 1000, endMs: 500 },
        { turnIndex: 1, startMs: 1000, endMs: 2000 },
        { turnIndex: 2, startMs: 100, endMs: 300 },
      ]).ok,
    ).toBe(false);
    expect(validateManifestEvents([{ turnIndex: 1, startMs: 0, endMs: 1000 }]).ok).toBe(true);
  });
});
