/**
 * Split a spoken line into chunks a TTS vendor accepts (Orpheus caps one request at
 * 200 characters). Splits at sentence ends first, then clause marks, then spaces, and
 * only as a last resort inside a word. Nothing is truncated or dropped: joining the
 * chunks with single spaces reproduces the line's words in order. The page mirrors
 * this in public/call-core.js (splitSpeechText) so it knows how many chunks to fetch;
 * the server is authoritative for the chunk text it synthesizes.
 */
export const MAX_SPEECH_CHUNK_CHARS = 200;

const ALWAYS_JOINED = /(?:^|\s)(?:mr|mrs|ms|dr|st|jr|sr)\.$/i;
const MAYBE_JOINED = /(?:^|\s|\d)(?:[ap]\.m|e\.g|i\.e|u\.s|etc|vs|no)\.$/i;

export function sentencesOf(text: string): string[] {
  const clean = text.trim().replace(/\s+/g, " ");
  const sentences: string[] = [];
  let start = 0;
  for (const match of clean.matchAll(/[.!?…]+["')\]]*(?=\s|$)/g)) {
    const end = match.index + match[0].length;
    const sentence = clean.slice(start, end).trim();
    const rest = clean.slice(end).trim();
    if (rest !== "" && ALWAYS_JOINED.test(sentence)) continue;
    if (/^[a-z]/.test(rest) && MAYBE_JOINED.test(sentence)) continue;
    if (sentence !== "") sentences.push(sentence);
    start = end;
  }
  const tail = clean.slice(start).trim();
  if (tail !== "") sentences.push(tail);
  return sentences;
}

export const LEAD_MIN_CHARS = 25;

export function splitSpeechText(
  text: string,
  maxChars: number = MAX_SPEECH_CHUNK_CHARS,
  lead = false,
): string[] {
  if (lead) {
    const sentences = sentencesOf(text);
    let first = sentences.shift() ?? "";
    while (first.length < LEAD_MIN_CHARS && sentences.length > 0) {
      first = `${first} ${sentences.shift()}`;
    }
    return [first, sentences.join(" ")].flatMap((part) => splitSpeechText(part, maxChars));
  }
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean === "") return [];
  if (clean.length <= maxChars) return [clean];

  // Sentence pieces first: keep the terminator with its sentence.
  const sentences = sentencesOf(clean);
  const pieces: string[] = [];
  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (trimmed === "") continue;
    if (trimmed.length <= maxChars) {
      pieces.push(trimmed);
      continue;
    }
    // Long sentence: split at clause marks, then spaces, then hard-cut.
    let rest = trimmed;
    while (rest.length > maxChars) {
      const window = rest.slice(0, maxChars + 1);
      let cut = Math.max(
        window.lastIndexOf(", "),
        window.lastIndexOf("; "),
        window.lastIndexOf(": "),
        window.lastIndexOf(" — "),
        window.lastIndexOf(" - "),
      );
      if (cut >= maxChars * 0.4) {
        cut += 1; // keep the clause mark with the first piece
      } else {
        cut = window.lastIndexOf(" ");
        if (cut < maxChars * 0.4) cut = maxChars;
      }
      pieces.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest !== "") pieces.push(rest);
  }

  // Pack neighbouring pieces into as few chunks as fit.
  const chunks: string[] = [];
  for (const piece of pieces) {
    const last = chunks[chunks.length - 1];
    if (last !== undefined && last.length + 1 + piece.length <= maxChars) {
      chunks[chunks.length - 1] = `${last} ${piece}`;
    } else {
      chunks.push(piece);
    }
  }
  return chunks;
}

const MIN_SCRIPTED_WORDS = 3;

export function speechChunks(text: string, scripted: Iterable<string>): string[] {
  const known = new Set<string>();
  for (const line of scripted) {
    const clean = line.trim().replace(/\s+/g, " ");
    if (clean.length > MAX_SPEECH_CHUNK_CHARS) continue;
    if (clean.split(" ").length >= MIN_SCRIPTED_WORDS) known.add(clean);
  }
  const sentences = sentencesOf(text);
  const parts: { text: string; scripted: boolean }[] = [];
  for (let at = 0; at < sentences.length; ) {
    let end = sentences.length;
    while (end > at && !known.has(sentences.slice(at, end).join(" "))) end--;
    const found = end > at;
    if (!found) end = at + 1;
    const piece = sentences.slice(at, end).join(" ");
    const last = parts[parts.length - 1];
    if (last && !found && !last.scripted) last.text += ` ${piece}`;
    else if (last && !(last.scripted && found) && last.text.length < LEAD_MIN_CHARS) {
      parts[parts.length - 1] = { text: `${last.text} ${piece}`, scripted: false };
    } else parts.push({ text: piece, scripted: found });
    at = end;
  }
  return parts.flatMap((part, i) =>
    splitSpeechText(part.text, MAX_SPEECH_CHUNK_CHARS, i === 0 && !part.scripted),
  );
}
