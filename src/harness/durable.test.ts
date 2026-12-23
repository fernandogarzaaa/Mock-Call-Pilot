import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FsStorage } from "../storage/fs.ts";
import {
  appendAuditDurable,
  enqueueScoringDurable,
  loadUpload,
  putChunkDurable,
  recoverScoringDurable,
  runScoringDurable,
  uploadMissing,
  verifyRecordingMedia,
} from "./durable.ts";

describe("durable persistence restart", () => {
  it("upload, scoring, audit survive recreating storage handle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mock-call-durable-"));
    const first = new FsStorage(dir, "secret", () => Date.now());
    const bytes = new TextEncoder().encode("chunk");
    const digest = createHash("sha256").update(bytes).digest("hex");
    await putChunkDurable(first, "u1", 2, 0, bytes, digest);
    await enqueueScoringDurable(first, "s1", true);
    await appendAuditDurable(first, {
      actor: "Harold",
      action: "read",
      sessionId: "s1",
      tenantId: "rhino",
    });

    // Simulated restart: fresh storage handle, same directory.
    const second = new FsStorage(dir, "secret", () => Date.now());
    const upload = await loadUpload(second, "u1");
    expect(upload && uploadMissing(upload)).toEqual([1]);
    expect((await enqueueScoringDurable(second, "s1", true)).duplicate).toBe(true);
    let runs = 0;
    expect(
      await runScoringDurable(second, "s1", async () => {
        runs++;
      }),
    ).toBe("done");
    expect(
      await runScoringDurable(second, "s1", async () => {
        runs++;
      }),
    ).toBe("done");
    expect(runs).toBe(1);
    expect(await recoverScoringDurable(second)).toEqual([]);
    const audit = await second.getJson<{ entries: { actor: string }[] }>("reliability/audit.json");
    expect(audit?.value.entries[0]?.actor).toBe("Harold");
  });

  it("codec seam: webm magic checked, corrupt blocked, limit labelled", () => {
    const webm = new Uint8Array(2048);
    webm.set([0x1a, 0x45, 0xdf, 0xa3]);
    const ok = verifyRecordingMedia(webm, "audio/webm");
    expect(ok.ok).toBe(true);
    expect(ok.decoded).toBe(false);
    expect(verifyRecordingMedia(new Uint8Array(2048), "audio/webm").ok).toBe(false);
    expect(verifyRecordingMedia(new Uint8Array(10), "audio/webm").reasons).toContain(
      "media_too_small",
    );
  });
});
