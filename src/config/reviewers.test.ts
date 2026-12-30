import { describe, expect, it } from "vitest";
import { parseReviewers } from "./reviewers.ts";

const ADA = "ada-made-up-code-1";
const BEN = "ben-made-up-code-2";
const parse = (REVIEWER_CODES?: string) =>
  parseReviewers({
    REVIEWER_CODES,
    ADMIN_CODE: "the-real-admin-code",
    ACCESS_CODE: "candidates-use-this",
    REVIEWER_GRANT_SECRET: "x",
  });

describe("the reviewer list", () => {
  it("is empty until the setting is filled in", () => {
    expect(parse()).toEqual({ reviewers: [], problems: [] });
    expect(parse(" \n , ")).toEqual({ reviewers: [], problems: [] });
  });

  it("reads one person per comma or line", () => {
    const people = [
      { name: "Ada", code: ADA },
      { name: "Ben Ortiz", code: BEN },
    ];
    expect(parse(`Ada=${ADA}, Ben Ortiz = ${BEN}`)).toEqual({ reviewers: people, problems: [] });
    expect(parse(`Ada=${ADA}\nBen Ortiz=${BEN}\n`)).toEqual({ reviewers: people, problems: [] });
  });

  it.each([
    ["no name", ADA],
    ["an empty name", `=${ADA}`],
    ["the name admin", `Admin=${ADA}`],
    ["a short code", "Ada=short"],
    ["a code with a space", "Ada=ada made up code 1"],
    ["the admin code", "Ada=the-real-admin-code"],
    ["the candidate code", "Ada=candidates-use-this"],
  ])("leaves out an entry with %s and says which one", (_why, text) => {
    const { reviewers, problems } = parse(`Ben=${BEN}, ${text}`);
    expect(reviewers).toEqual([{ name: "Ben", code: BEN }]);
    expect(problems).toEqual([expect.stringMatching(/^Reviewer 2 on the list can't sign in: /)]);
    expect(problems.join()).not.toMatch(/Ada|made-up|short|the-real/);
  });

  it("lets nobody in on a shared code or name, so removing one never lets the other in", () => {
    for (const text of [`Ada=${ADA}, Ben=${ADA}`, `Ada=${ADA}, ada=${BEN}`]) {
      const { reviewers, problems } = parse(text);
      expect(reviewers).toEqual([]);
      expect(problems).toHaveLength(2);
    }
  });

  it("says when review links can't be made", () => {
    const { reviewers, problems } = parseReviewers({ REVIEWER_CODES: `Ada=${ADA}` });
    expect(reviewers).toHaveLength(1);
    expect(problems.join()).toContain("REVIEWER_GRANT_SECRET");
  });
});
