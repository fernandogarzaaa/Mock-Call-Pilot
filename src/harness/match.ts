export type Matcher = (text: string) => number;

const NEVER: Matcher = () => -1;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function phrase(words: string): RegExp {
  const lead = /^\w/.test(words) ? "\\b" : "";
  const exact = /^[A-Z]{2}\b/.test(words) ? "" : "i";
  return new RegExp(lead + escapeRegExp(words).replace(/\s+/g, "\\s+"), exact);
}

export function matcher(keywords: readonly string[] | undefined): Matcher {
  const rules = (keywords ?? [])
    .map((keyword) =>
      keyword
        .split(" + ")
        .map((part) => part.trim())
        .filter(Boolean)
        .map(phrase),
    )
    .filter((parts) => parts.length > 0);
  if (rules.length === 0) return NEVER;
  return (text) => {
    let first = -1;
    for (const parts of rules) {
      const hits = parts.map((part) => text.search(part));
      if (hits.some((hit) => hit < 0)) continue;
      const at = Math.min(...hits);
      if (first < 0 || at < first) first = at;
    }
    return first;
  };
}

export const says = (match: Matcher, text: string): boolean => match(text) >= 0;
