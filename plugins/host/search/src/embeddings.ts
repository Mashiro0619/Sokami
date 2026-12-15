// Clean-room MIT OpenAI-compatible remote `/v1/embeddings` client, cosine similarity, and weighted RRF fusion.

import { createHash } from "node:crypto";
import { redactText } from "@sokami/contracts";
import { type EffectiveProxy, safeFetch } from "@sokami/safe-net";

const NATIVE_FETCH = globalThis.fetch;

export interface EmbeddingClientConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly dimensions?: number;
}

const MAX_BATCH_INPUTS = 64;
const MAX_INPUT_UTF8_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

/** Validates and normalizes an OpenAI-compatible embeddings base URL (`http:`/`https:`, no embedded creds/query). */
export function normalizeEmbeddingBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (trimmed === "" || trimmed.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return null;
  return parsed.href.replace(/\/+$/u, "");
}

/** Computes an opaque vector-space fingerprint so stored vectors never mix incompatible models or dimensions. */
export function computeVectorSpaceFingerprint(config: EmbeddingClientConfig): string {
  const normalizedBase = normalizeEmbeddingBaseUrl(config.baseUrl) ?? config.baseUrl.trim();
  const payload = JSON.stringify([
    normalizedBase,
    config.model.trim(),
    config.dimensions ?? "server-default",
    "sokami-embed-v1",
  ]);
  return `remote-openai:${createHash("sha256").update(payload).digest("hex").slice(0, 24)}`;
}

/** Encodes a `Float32Array` vector to a compact `Uint8Array` for SQLite `BLOB` storage. */
export function encodeFloat32Vector(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
}

/** Decodes a SQLite `BLOB` back to a `Float32Array` (returns `null` on misaligned byte length). */
export function decodeFloat32Vector(blob: Uint8Array): Float32Array | null {
  if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null;
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

/** Computes cosine similarity in `[-1, 1]` between two equal-length vectors. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] as number;
    const vb = b[i] as number;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

/**
 * Weighted Reciprocal Rank Fusion (`k = 60`) with top-rank bonuses (`+0.05` for #1, `+0.02` for #2–#3).
 * Returns IDs sorted descending by fused score.
 */
export function fuseWeightedRrf(
  lists: readonly { readonly weight: number; readonly ids: readonly string[] }[],
  k = 60,
): Array<{ readonly id: string; readonly score: number; readonly bestRank: number }> {
  const scores = new Map<string, number>();
  const bestRanks = new Map<string, number>();

  for (const list of lists) {
    if (list.weight <= 0) continue;
    for (let rank = 0; rank < list.ids.length; rank += 1) {
      const id = list.ids[rank];
      if (id === undefined) continue;
      scores.set(id, (scores.get(id) ?? 0) + list.weight / (k + rank + 1));
      const prevBest = bestRanks.get(id);
      if (prevBest === undefined || rank < prevBest) {
        bestRanks.set(id, rank);
      }
    }
  }

  const out: Array<{ readonly id: string; readonly score: number; readonly bestRank: number }> = [];
  for (const [id, base] of scores) {
    const bestRank = bestRanks.get(id) ?? Number.MAX_SAFE_INTEGER;
    const bonus = bestRank === 0 ? 0.05 : bestRank <= 2 ? 0.02 : 0;
    out.push({ id, score: base + bonus, bestRank });
  }
  out.sort((a, b) => b.score - a.score || a.bestRank - b.bestRank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

/** Fetches validated float32 embeddings from an OpenAI-compatible `POST <baseUrl>/embeddings` endpoint. */
export async function fetchOpenAiEmbeddings(
  config: EmbeddingClientConfig,
  inputs: readonly string[],
  signal?: AbortSignal,
  options?: { readonly proxy?: EffectiveProxy; readonly fetchImpl?: typeof fetch },
): Promise<Float32Array[]> {
  const base = normalizeEmbeddingBaseUrl(config.baseUrl);
  if (base === null) {
    throw new Error("Invalid embedding endpoint URL");
  }
  const model = config.model.trim();
  if (model === "" || model.length > 256) {
    throw new Error("Invalid embedding model identifier");
  }
  if (inputs.length === 0) return [];
  if (inputs.length > MAX_BATCH_INPUTS) {
    throw new Error(`Embedding batch exceeds max size (${MAX_BATCH_INPUTS})`);
  }

  const sanitizedInputs = inputs.map((raw) => {
    const redacted = redactText(raw, { maxLength: Number.POSITIVE_INFINITY });
    const trimmed = redacted.trim();
    const text = trimmed === "" ? " " : trimmed;
    if (Buffer.byteLength(text, "utf8") <= MAX_INPUT_UTF8_BYTES) return text.toWellFormed();
    // Cap oversized input without splitting UTF-16 surrogate pairs.
    let end = Math.floor(MAX_INPUT_UTF8_BYTES / 3);
    if (end > 0) {
      const lastCode = text.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
    }
    return text.slice(0, end).toWellFormed();
  });

  const endpoint = base.endsWith("/embeddings") ? base : `${base}/embeddings`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey !== undefined && config.apiKey.trim() !== "") {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }
  const body = JSON.stringify({
    model,
    input: sanitizedInputs,
    encoding_format: "float",
    ...(config.dimensions !== undefined &&
    Number.isInteger(config.dimensions) &&
    config.dimensions >= 1 &&
    config.dimensions <= 4096
      ? { dimensions: config.dimensions }
      : {}),
  });

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), REQUEST_TIMEOUT_MS);
  const onParentAbort = (): void => ac.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const patchedGlobalFetch =
      options?.fetchImpl === undefined && globalThis.fetch !== NATIVE_FETCH ? globalThis.fetch : undefined;
    const effectiveFetchImpl = options?.fetchImpl ?? patchedGlobalFetch;
    const response = await safeFetch(
      endpoint,
      {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: ac.signal,
      },
      {
        allowLoopback: true,
        allowPrivate: true,
        allowProxyDnsFallback: true,
        ...(options?.proxy !== undefined ? { proxy: options.proxy } : {}),
        ...(effectiveFetchImpl !== undefined ? { fetchImpl: effectiveFetchImpl, skipDnsCheck: true } : {}),
      },
    );
    if (!response.ok) {
      throw new Error(`Embeddings request failed with HTTP ${response.status}`);
    }
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
      throw new Error("Embeddings response exceeds 8 MiB safety cap");
    }
    const rawBuf = Buffer.from(await response.arrayBuffer());
    if (rawBuf.byteLength > MAX_RESPONSE_BYTES) {
      throw new Error("Embeddings response exceeds 8 MiB safety cap");
    }
    const parsed = JSON.parse(rawBuf.toString("utf8")) as {
      readonly data?: readonly { readonly index?: unknown; readonly embedding?: unknown }[];
    };
    if (!Array.isArray(parsed.data) || parsed.data.length !== sanitizedInputs.length) {
      throw new Error("Embeddings response count mismatch");
    }

    const ordered: Array<Float32Array | undefined> = new Array(sanitizedInputs.length);
    let expectedDim: number | undefined = config.dimensions;

    for (const item of parsed.data) {
      const idx = item.index;
      if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= sanitizedInputs.length) {
        throw new Error("Embeddings response returned out-of-range index");
      }
      if (ordered[idx] !== undefined) {
        throw new Error("Embeddings response returned duplicate index");
      }
      if (!Array.isArray(item.embedding) || item.embedding.length === 0 || item.embedding.length > 4096) {
        throw new Error("Embeddings response vector dimension out of range");
      }
      if (expectedDim === undefined) expectedDim = item.embedding.length;
      else if (item.embedding.length !== expectedDim) {
        throw new Error("Embeddings response vectors have inconsistent dimensions");
      }

      const vec = new Float32Array(item.embedding.length);
      let hasNonZero = false;
      for (let i = 0; i < item.embedding.length; i += 1) {
        const val = item.embedding[i];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new Error("Embeddings response contains non-finite value");
        }
        const f32 = Math.fround(val);
        if (!Number.isFinite(f32)) {
          throw new Error("Embeddings response overflows float32");
        }
        if (f32 !== 0) hasNonZero = true;
        vec[i] = f32;
      }
      if (!hasNonZero) {
        throw new Error("Embeddings response returned an all-zero vector");
      }
      ordered[idx] = vec;
    }

    return ordered.map((v) => {
      if (v === undefined) throw new Error("Embeddings response missing vector");
      return v;
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}
