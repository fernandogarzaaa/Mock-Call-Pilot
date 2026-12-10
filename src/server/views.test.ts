import { describe, expect, it } from "vitest";
import type { SessionState } from "../types/index.ts";
import { recordingPage } from "./views.ts";

describe("recordingPage approved reply", () => {
  it("never renders a placeholder callerReply from a stored recording", async () => {
    const state: SessionState = {
      id: "abc",
      name: "Gabriel",
      stage: "d4_schedule",
      usedObjections: ["obj.havetelematics"],
      startedAt: "2026-12-10T01:53:00Z",
      endReason: "booked",
      turns: [
        {
          index: 0,
          clientMs: 1,
          candidateText: "pitch",
          prospect: {
            lineId: "obj.havetelematics",
            text: "We've already got GPS on our trucks.",
            callerReply: "PLACEHOLDER obj.havetelematics.reply: not client-approved",
          },
        },
      ],
    };
    const html = await recordingPage(state, false);
    expect(html).not.toContain("PLACEHOLDER");
    expect(html).not.toContain("Approved reply");
    expect(html).toContain("already got GPS");
  });
});
