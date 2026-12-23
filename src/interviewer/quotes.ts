interface Word {
  text: string;
  from: number;
  to: number;
}

const WORD = /[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu;

function words(text: string): Word[] {
  return [...text.replace(/[\u2018\u2019\u02bc]/g, "'").matchAll(WORD)].map((match) => ({
    text: match[0].toLowerCase(),
    from: match.index,
    to: match.index + match[0].length,
  }));
}

function finderIn(answer: string): (parts: string[]) => string[] | null {
  const said = words(answer);
  return (parts) => {
    let from = 0;
    const found: string[] = [];
    for (const part of parts) {
      const wanted = words(part);
      const at = said.findIndex(
        (_, i) => i >= from && wanted.every((word, offset) => said[i + offset]?.text === word.text),
      );
      const first = said[at];
      const last = said[at + wanted.length - 1];
      if (wanted.length === 0 || !first || !last) return null;
      const start = first.from - (wanted[0]?.from ?? 0);
      const exact = start >= 0 && answer.startsWith(part, start);
      found.push(exact ? part : answer.slice(first.from, last.to));
      from = at + wanted.length;
    }
    return found;
  };
}

/** Finds a quote inside one of the answers. Words from two answers never make one quote. */
export function quoteFinder(answers: readonly string[]): (quote: unknown) => string[] {
  const finders = answers.map(finderIn);
  return (quote) => {
    if (typeof quote !== "string") return [];
    const parts = quote
      .replace(/^\s*(?:candidate|prospect):\s*/i, "")
      .split(/\.{3,}|\u2026/)
      .map((part) => part.trim())
      .filter((part) => part !== "");
    if (parts.length === 0) return [];
    for (const find of finders) {
      const found = find(parts);
      if (found) return found;
    }
    return [];
  };
}
