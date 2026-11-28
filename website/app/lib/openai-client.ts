/**
 * OpenAI client — thin fetch wrapper around Chat Completions.
 *
 * Same shape as the Anthropic call in `/api/scan/fix/route.ts`: no SDK,
 * direct HTTPS POST, short request timeout, classified errors. Bound to
 * `OPENAI_API_KEY`.
 *
 * Cost note: this is invoked only from `runConsensus()` (Nuclear tier
 * opt-in via `consensus: true`). Quick / Full / Scan+Fix never call OpenAI.
 */
import { loggedFailure } from "./api-error";

interface OpenAiCallOptions {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
  timeoutMs?: number;
}

interface OpenAiResponse {
  status: number;
  ok: boolean;
  text: string;
  usage: { promptTokens: number; completionTokens: number };
  rawError?: string;
}

const ENDPOINT = "https://api.openai.com/v1/chat/completions";
const DEFAULT_TIMEOUT_MS = 45_000;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

/**
 * Resolve the Chat Completions endpoint.
 * When `AI_BASE_URL` is configured, allows `https:` gateways or loopback-only
 * `http:` bridges and fails closed (`null`) on malformed or unsafe URLs.
 */
export function resolveChatCompletionsUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = typeof env.AI_BASE_URL === "string" ? env.AI_BASE_URL.trim() : "";
  if (!raw) return ENDPOINT;
  const cleaned = raw.replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(cleaned);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  const schemeOk = u.protocol === "https:" || (u.protocol === "http:" && isLoopbackHost(u.hostname));
  if (!schemeOk) return null;
  const basePath = u.pathname.replace(/\/+$/, "");
  u.pathname = /\/v1$/i.test(basePath) ? `${basePath}/chat/completions` : `${basePath}/v1/chat/completions`;
  return u.toString();
}

export function isOpenAiConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const base = typeof env.AI_BASE_URL === "string" ? env.AI_BASE_URL.trim() : "";
  if (base) return resolveChatCompletionsUrl(env) !== null;
  return Boolean(typeof env.OPENAI_API_KEY === "string" && env.OPENAI_API_KEY.trim());
}

export async function openAiCall(opts: OpenAiCallOptions): Promise<OpenAiResponse> {
  const baseUrl = (process.env.AI_BASE_URL || "").trim();
  const endpoint = resolveChatCompletionsUrl(process.env);
  if (!endpoint) {
    return {
      ok: false,
      status: 0,
      text: "",
      usage: { promptTokens: 0, completionTokens: 0 },
      rawError: "AI_BASE_URL is invalid or uses a disallowed scheme",
    };
  }
  const apiKey = baseUrl
    ? (process.env.AI_API_KEY || process.env.OPENAI_API_KEY || "").trim()
    : (process.env.OPENAI_API_KEY || "").trim();
  if (!baseUrl && !apiKey) {
    return {
      ok: false,
      status: 0,
      text: "",
      usage: { promptTokens: 0, completionTokens: 0 },
      rawError: "OPENAI_API_KEY not configured",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const payload = {
    model: opts.model,
    messages: [
      { role: "system", content: opts.systemPrompt },
      { role: "user", content: opts.userPrompt },
    ],
    max_tokens: opts.maxTokens,
    temperature: 0.2,
  };

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    connection: "close",
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
      keepalive: false,
    });

    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        text: "",
        usage: { promptTokens: 0, completionTokens: 0 },
        rawError: text.slice(0, 500),
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        status: res.status,
        text: "",
        usage: { promptTokens: 0, completionTokens: 0 },
        rawError: "non-JSON OpenAI response",
      };
    }
    return extract(parsed, res.status);
  } catch (err) {
    return {
      ok: false,
      status: 0,
      text: "",
      usage: { promptTokens: 0, completionTokens: 0 },
      rawError: loggedFailure("openai-client", err, "the provider call did not complete"),
    };
  } finally {
    clearTimeout(timer);
  }
}

interface ChatChoice {
  message?: { content?: string };
}
interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

function extract(raw: unknown, status: number): OpenAiResponse {
  const r = raw as { choices?: ChatChoice[]; usage?: ChatUsage };
  const content = r?.choices?.[0]?.message?.content ?? "";
  const usage = r?.usage ?? {};
  return {
    ok: true,
    status,
    text: String(content),
    usage: {
      promptTokens: Number(usage.prompt_tokens ?? 0),
      completionTokens: Number(usage.completion_tokens ?? 0),
    },
  };
}
