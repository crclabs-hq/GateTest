/**
 * OpenAI-compatible chat client — thin fetch wrapper around Chat Completions.
 * Supports operator `AI_BASE_URL` gateways via `@lib/ai-gateway-url` (SSRF-safe,
 * no redirects, optional `AI_API_KEY` only — never forwards `OPENAI_API_KEY`).
 * Cost note: invoked only from `runConsensus()` (Nuclear tier opt-in).
 */
import { loggedFailure } from "./api-error";
import {
  resolveChatCompletionsUrl as resolveUrl,
  isOpenAiConfigured as isConfigured,
  resolveOpenAiCallTarget,
} from "@lib/ai-gateway-url";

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

const DEFAULT_TIMEOUT_MS = 45_000;
const EMPTY_USAGE = { promptTokens: 0, completionTokens: 0 };
const fail = (status: number, rawError: string): OpenAiResponse => ({
  ok: false, status, text: "", usage: { ...EMPTY_USAGE }, rawError,
});

export function resolveChatCompletionsUrl(env: Record<string, string | undefined> = process.env): string | null { return resolveUrl(env); }
export function isOpenAiConfigured(env: Record<string, string | undefined> = process.env): boolean { return isConfigured(env); }

export async function openAiCall(opts: OpenAiCallOptions): Promise<OpenAiResponse> {
  const target = resolveOpenAiCallTarget({ ...process.env, OPENAI_API_KEY: process.env.OPENAI_API_KEY });
  if (!target.ok) return fail(0, target.error);
  const { endpoint, headers } = target;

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

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
      keepalive: false,
      redirect: "error",
    });
    const text = await res.text();
    if (!res.ok) return fail(res.status, text.slice(0, 500));
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail(res.status, "non-JSON OpenAI response");
    }
    return extract(parsed, res.status);
  } catch (err) {
    return fail(0, loggedFailure("openai-client", err, "the provider call did not complete"));
  } finally {
    clearTimeout(timer);
  }
}

interface ChatChoice { message?: { content?: string }; }
interface ChatUsage { prompt_tokens?: number; completion_tokens?: number; }

function extract(raw: unknown, status: number): OpenAiResponse {
  const r = raw as { choices?: ChatChoice[]; usage?: ChatUsage };
  const usage = r?.usage ?? {};
  return {
    ok: true,
    status,
    text: String(r?.choices?.[0]?.message?.content ?? ""),
    usage: {
      promptTokens: Number(usage.prompt_tokens ?? 0),
      completionTokens: Number(usage.completion_tokens ?? 0),
    },
  };
}
