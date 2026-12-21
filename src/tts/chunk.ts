/**
 * Split a spoken line into chunks a TTS vendor accepts (Orpheus caps one request at
 * 200 characters). Splits at sentence ends first, then clause marks, then spaces, and
 * only as a last resort inside a word. Nothing is truncated or dropped: joining the
 * chunks with single spaces reproduces the line's words in order. The page mirrors
 * this in public/call-core.js (splitSpeechText) so it knows how many chunks to fetch;
 * the server is authoritative for the chunk text it synthesizes.
 */
export const MAX_SPEECH_CHUNK_CHARS = 200;

export function splitSpeechText(text: string, maxChars: number = MAX_SPEECH_CHUNK_CHARS): string[] {
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean === "") return [];
  if (clean.length <= maxChars) return [clean];

  // Sentence pieces first: keep the terminator with its sentence.
  const sentences = clean.match(/[^.!?…]+[.!?…]+["')\]]*\s*|[^.!?…]+$/g) ?? [clean];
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
