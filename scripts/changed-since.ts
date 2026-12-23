import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

export function changedSince(commit: string, root = ROOT): string[] | null {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" })
      .split("\n")
      .filter(Boolean);
  try {
    git("merge-base", "--is-ancestor", commit, "HEAD");
    return [
      ...git("diff", "--name-only", commit, "--", ".", ":(exclude)docs"),
      ...git("ls-files", "--others", "--exclude-standard", "--", ".", ":(exclude)docs"),
    ];
  } catch {
    return null;
  }
}
