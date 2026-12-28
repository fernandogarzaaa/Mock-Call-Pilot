export function spokenSoFar(json: string): { text: string; done: boolean } | null {
  const start = /^\s*\{\s*"text"\s*:\s*"/.exec(json)?.[0].length;
  if (start === undefined) return null;
  let end = start;
  while (end < json.length && json[end] !== '"') end += json[end] === "\\" ? 2 : 1;
  const done = end < json.length;
  const raw = json.slice(start, end).replace(/\\(?:u[\da-f]{0,3})?$/i, "");
  try {
    return { text: JSON.parse(`"${raw}"`), done };
  } catch {
    return null;
  }
}
