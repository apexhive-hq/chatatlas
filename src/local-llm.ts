import type { LocalModelConfig } from './types.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateModelEndpoint(rawUrl: string, allowRemote = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid model endpoint URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported model endpoint protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowRemote && !LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Refusing non-loopback model endpoint (${host}). Pass --allow-remote explicitly to override.`,
    );
  }
  return parsed;
}

export async function checkModelEndpoint(
  config: LocalModelConfig,
): Promise<{ reachable: boolean; models: string[]; detail?: string }> {
  const base = validateModelEndpoint(config.endpoint, config.allowRemote);
  const path = config.provider === 'ollama' ? '/api/tags' : '/v1/models';
  const target = new URL(path, base);

  try {
    const res = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(4000) });
    if (!res.ok) {
      return { reachable: false, models: [], detail: `HTTP ${res.status}` };
    }
    const json = (await res.json()) as Record<string, unknown>;
    const list =
      config.provider === 'ollama'
        ? (Array.isArray(json.models) ? json.models : []).map((m) =>
            String((m as Record<string, unknown>).name ?? ''),
          )
        : (Array.isArray(json.data) ? json.data : []).map((m) =>
            String((m as Record<string, unknown>).id ?? ''),
          );
    return { reachable: true, models: list.filter(Boolean) };
  } catch (err) {
    return {
      reachable: false,
      models: [],
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function embedTexts(
  texts: string[],
  config: LocalModelConfig,
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const base = validateModelEndpoint(config.endpoint, config.allowRemote);
  const model = config.embedModel || 'nomic-embed-text';

  if (config.provider === 'ollama') {
    const target = new URL('/api/embed', base);
    const res = await fetch(target, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: texts }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Ollama /api/embed failed with HTTP ${res.status}`);
    }
    const json = (await res.json()) as { embeddings?: number[][]; embedding?: number[] };
    if (Array.isArray(json.embeddings)) return json.embeddings;
    if (Array.isArray(json.embedding)) return [json.embedding];
    throw new Error('Ollama /api/embed returned no embeddings.');
  }

  const target = new URL('/v1/embeddings', base);
  const res = await fetch(target, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, input: texts }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`OpenAI-compat /v1/embeddings failed with HTTP ${res.status}`);
  }
  const json = (await res.json()) as { data?: Array<{ embedding: number[]; index?: number }> };
  if (!Array.isArray(json.data)) {
    throw new Error('OpenAI-compat /v1/embeddings returned no data.');
  }
  return [...json.data]
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((d) => d.embedding);
}

export async function askLocalModel(params: {
  question: string;
  contextMarkdown: string;
  config: LocalModelConfig;
}): Promise<string> {
  const base = validateModelEndpoint(params.config.endpoint, params.config.allowRemote);
  const model = params.config.chatModel || 'qwen2.5:7b';
  const systemPrompt =
    'You are ChatAtlas local assistant. Answer concisely using ONLY the provided stitched conversation excerpts. Always cite the exact coordinates ([account], source, date, and turn range) when referencing any fact. Never fabricate details.';
  const userPrompt = `Question: ${params.question}\n\nStitched History Context:\n${params.contextMarkdown}`;

  if (params.config.provider === 'ollama') {
    const target = new URL('/api/chat', base);
    const res = await fetch(target, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      throw new Error(`Ollama /api/chat failed with HTTP ${res.status}`);
    }
    const json = (await res.json()) as { message?: { content?: string } };
    return json.message?.content?.trim() ?? '';
  }

  const target = new URL('/v1/chat/completions', base);
  const res = await fetch(target, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    throw new Error(`OpenAI-compat /v1/chat/completions failed with HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return json.choices?.[0]?.message?.content?.trim() ?? '';
}
