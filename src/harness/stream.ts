/** Incremental sentence emission from a token stream. Each complete sentence
 *  can go to TTS while later tokens still arrive. Gate-check each sentence
 *  before speech. Wiring into the turn route needs SSE to the page. */
export async function* streamSentences(tokens: AsyncIterable<string>): AsyncGenerator<string> {
  let buffer = "";
  for await (const token of tokens) {
    buffer += token;
    let match = buffer.match(/^([\s\S]*?[.!?])\s+([\s\S]*)$/);
    while (match) {
      const sentence = (match[1] ?? "").trim();
      buffer = match[2] ?? "";
      if (sentence) yield sentence;
      match = buffer.match(/^([\s\S]*?[.!?])\s+([\s\S]*)$/);
    }
  }
  const rest = buffer.trim();
  if (rest) yield rest;
}
