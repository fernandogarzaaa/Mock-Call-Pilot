const ATTEMPT_TIMEOUT_MS = 10_000;
const LONGEST_WAIT_MS = 2000;
const DEFAULT_WAIT_MS = 300;

export function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

export function errorDetail(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : "request failed";
}

export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (header === null || header.trim() === "") return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function fetchWithOneRetry(url: string, init: RequestInit): Promise<Response> {
  const attempt = () => fetch(url, { ...init, signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS) });
  let response: Response;
  try {
    response = await attempt();
  } catch (error) {
    if (isTimeout(error)) throw error;
    await sleep(DEFAULT_WAIT_MS);
    return attempt();
  }
  if (response.status !== 429 && response.status < 500) return response;
  const retryAfter = retryAfterMs(response.headers.get("retry-after"));
  // A 429 with no short retry-after is a quota cap. Retrying burns the same counter.
  if (response.status === 429 && (retryAfter === null || retryAfter > LONGEST_WAIT_MS)) {
    return response;
  }
  const wait = retryAfter ?? DEFAULT_WAIT_MS;
  if (wait > LONGEST_WAIT_MS) return response;
  await response.body?.cancel().catch(() => undefined);
  await sleep(wait);
  return attempt();
}
