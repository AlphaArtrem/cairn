// Small HTTP helpers shared by the providers that call a model over fetch (the
// AI reviewer and the ollama and voyage embedding providers). Nothing here
// logs or echoes a request: errors carry fixed descriptions only, so an API key
// in a header can never reach an error message.

export const RETRYABLE_STATUSES = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
export const MAX_RETRY_WAIT_MS = 10000;

// Reads a response body up to `maxBytes`, failing past the cap.
export async function readCappedText(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) throw new Error(`response is larger than ${maxBytes} bytes`);
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`response is larger than ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

// The API error type from an error body, only when it is a plain identifier.
// Anything else (including an echoed request) becomes `unknown_error`.
function errorTypeOf(text) {
  try {
    const type = JSON.parse(text)?.error?.type;
    return typeof type === 'string' && /^[a-z_]{1,64}$/.test(type) ? type : 'unknown_error';
  } catch {
    return 'unknown_error';
  }
}

export async function errorType(response, maxBytes) {
  try {
    return errorTypeOf(await readCappedText(response, maxBytes));
  } catch {
    return 'unknown_error';
  }
}

// An error response read once: its error type (see errorType) and the first
// `textBytes` of the body. The text is for failure classification only
// (ai-health.mjs): it can echo a request, so it is never shown or stored.
export async function readErrorBody(response, maxBytes, textBytes = 8192) {
  try {
    const text = await readCappedText(response, maxBytes);
    return { type: errorTypeOf(text), text: text.slice(0, textBytes) };
  } catch {
    return { type: 'unknown_error', text: '' };
  }
}

// Wait before a retry: the Retry-After header when present, else exponential
// backoff, capped at `maxWaitMs`.
export function retryDelay(response, attempt, maxWaitMs = MAX_RETRY_WAIT_MS) {
  const header = Number(response?.headers?.get?.('retry-after'));
  if (Number.isFinite(header) && header >= 0) return Math.min(header * 1000, maxWaitMs);
  return Math.min(500 * 2 ** attempt, maxWaitMs);
}

export function defaultSleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

// A fixed description of a fetch failure: never error.message or error.cause,
// which can include the URL or request details.
export function describeFetchError(error, { aborted, timeoutMs }) {
  if (aborted) return `request timed out after ${timeoutMs}ms`;
  if (/larger than/.test(error?.message ?? '')) return error.message;
  return `request failed (${error?.name === 'Error' || error?.name === 'TypeError' ? 'network error' : error?.name ?? 'error'})`;
}
