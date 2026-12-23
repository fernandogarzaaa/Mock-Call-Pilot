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

export function quoteFinder(transcript: string): (quote: unknown) => string[] {
  const said = words(transcript);
  const locate = (part: string): string | null => {
    if (transcript.includes(part)) return part;
    const wanted = words(part);
    if (wanted.length === 0) return null;
    const at = said.findIndex((_, i) =>
      wanted.every((word, offset) => said[i + offset]?.text === word.text),
    );
    const first = said[at];
    const last = said[at + wanted.length - 1];
    return first && last ? transcript.slice(first.from, last.to) : null;
  };
  return (quote) => {
    if (typeof quote !== "string") return [];
    const parts = quote
      .replace(/^\s*(?:candidate|prospect):\s*/i, "")
      .split(/\.{3,}|\u2026/)
      .map((part) => part.trim())
      .filter((part) => part !== "");
    const found = parts.map(locate);
    return found.every((part) => part !== null) ? found : [];
  };
}
