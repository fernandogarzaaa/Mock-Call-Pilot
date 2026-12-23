import { describe, expect, it } from "vitest";
import { CLIENT_CALLS, hasCalls, loadCalls, runCall, SYNTHETIC_CALLS } from "./calls.fixture.ts";
import { lintDefinition } from "./router.ts";

function checks(name: string, dir: string) {
  describe(name, () => {
    const set = loadCalls(dir);

    it.each([...set.definitions.values()].map((def) => [def.id, def] as const))(
      "%s passes the definition lint",
      (_id, def) => {
        expect(lintDefinition(def)).toEqual({ errors: [], warnings: [] });
      },
    );

    it.each(set.calls.map((call) => [`${call.title} (${call.id})`, call] as const))(
      "%s",
      async (_title, call) => {
        const { state, prospect, time, invite } = await runCall(set, call);
        const said = prospect.join("\n");
        const { expect: want } = call;
        expect(state.endReason ?? null, said).toBe(want.end);
        expect(state.interview?.raisedBankIds, said).toEqual(want.raised);
        if (want.handled) expect(state.interview?.handledBankIds, said).toEqual(want.handled);
        expect(time, said).toBe(want.time ?? "");
        expect(invite, said).toBe(want.invite ?? "none");
        if (want.prospect) expect(prospect).toEqual(want.prospect);
        for (const line of want.says ?? []) expect(said).toContain(line);
        for (const line of want.never ?? []) expect(said).not.toContain(line);
        for (const [i, line] of prospect.entries()) expect(line).not.toBe(prospect[i - 1]);
      },
    );
  });
}

checks("synthetic calls", SYNTHETIC_CALLS);

if (hasCalls(CLIENT_CALLS)) checks("the clients' own scripts", CLIENT_CALLS);
else {
  describe.skip(`the clients' own scripts: no ${CLIENT_CALLS}/calls.json here`, () => {
    it("not run", () => {});
  });
}
