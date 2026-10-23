/**
 * Minimal text/event-stream parser. Enough for our shape (event: ... \n
 * data: ... \n \n). Keep-alive comment lines (":...") are ignored. Returns
 * when the server closes the stream or the signal aborts.
 *
 * The handler runs OUTSIDE the parse try (onboarding PR 3, measured
 * 2026-10-08): a page throws from its handler to stop on an `error` event,
 * and while the call sat inside the try, that throw was caught as a JSON
 * parse failure and the handler ran a second time with the unparsed text,
 * so the visitor read the raw `{"error":…}` payload. A handler's throw now
 * propagates once; only a payload that is not JSON reaches it as a string.
 */

/** The `data:` payload as JSON, or the text itself when it is not JSON. */
function parseData(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw; // error-ok — a non-JSON payload is delivered as text, by contract
  }
}

export async function consumeSseStream(
  res: Response,
  onEvent: (event: string, data: unknown) => void,
  signal: AbortSignal
): Promise<void> {
  if (!res.body) throw new Error("Stream response had no body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "message";
  let currentData = "";
  const flush = () => {
    const event = currentEvent;
    const raw = currentData;
    currentEvent = "message";
    currentData = "";
    if (raw) onEvent(event, parseData(raw));
  };
  while (true) {
    if (signal.aborted) {
      try { await reader.cancel(); } catch { /* error-ok — the reader may already be released; the abort is honoured either way */ }
      return;
    }
    const { done, value } = await reader.read();
    if (done) {
      if (currentData) flush();
      return;
    }
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (line.startsWith(":")) continue;
      if (line === "") { flush(); continue; }
      if (line.startsWith("event:")) currentEvent = line.slice(6).trim();
      else if (line.startsWith("data:")) currentData += (currentData ? "\n" : "") + line.slice(5).trim();
    }
  }
}
