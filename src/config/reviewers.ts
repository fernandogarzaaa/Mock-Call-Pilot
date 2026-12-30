export interface Reviewer {
  name: string;
  code: string;
}

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} .'-]{0,39}$/u;
const MIN_CODE_LENGTH = 16;

export interface ReviewerList {
  reviewers: Reviewer[];
  problems: string[];
}

export function parseReviewers(env: Record<string, string | undefined>): ReviewerList {
  const entries = (env.REVIEWER_CODES ?? "")
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf("=");
      return at < 0
        ? { name: "", code: "" }
        : { name: entry.slice(0, at).trim(), code: entry.slice(at + 1).trim() };
    });
  const shared = (matches: (other: Reviewer) => boolean) => entries.filter(matches).length > 1;
  const problemWith = ({ name, code }: Reviewer): string | null => {
    if (!NAME.test(name)) return "write it as Name=code";
    if (name.toLowerCase() === "admin") return "a reviewer can't be named admin";
    if (code.length < MIN_CODE_LENGTH || /\s/.test(code)) {
      return `its code needs at least ${MIN_CODE_LENGTH} characters and no spaces`;
    }
    if (code === env.ADMIN_CODE || code === env.ACCESS_CODE) {
      return "its code is already the admin or candidate code";
    }
    if (shared((other) => other.code === code)) return "another entry has the same code";
    if (shared((other) => other.name.toLowerCase() === name.toLowerCase())) {
      return "another entry has the same name";
    }
    return null;
  };
  const checked = entries.map((entry) => ({ entry, problem: problemWith(entry) }));
  const problems = checked.flatMap(({ problem }, index) =>
    problem ? [`Reviewer ${index + 1} on the list can't sign in: ${problem}.`] : [],
  );
  if (entries.length > 0 && !env.REVIEWER_GRANT_SECRET) {
    problems.push("Review links can't be made: REVIEWER_GRANT_SECRET is not set.");
  }
  return {
    reviewers: checked.filter(({ problem }) => !problem).map(({ entry }) => entry),
    problems,
  };
}
