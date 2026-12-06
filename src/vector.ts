/**
 * 词法一二三元索引 + 零密钥 Int8 量化向量工具（避免 node-gyp / sqlite-vec 编译依赖）。
 */

export const LOCAL_VECTOR_DIM = 128;

/** 为中英文混合文本构建 FTS5 友好的分词串：支持单字中文、二元、三元切分及前 24 个去重词元。 */
export function buildSearchTokens(text: string): string {
  const clean = String(text ?? '')
    .toLowerCase()
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!clean) return '';

  const shortWords: string[] = [];
  const bigrams: string[] = [];
  const trigrams: string[] = [];
  const longWords: string[] = [];
  const singleChars: string[] = [];
  const words = clean.split(/[\s,.;:!?()[\]{}<>"'`~\\/，。！？、；：「」『』（）【】—…]+/).filter(Boolean);
  for (const w of words) {
    const hasCjk = /[\u4e00-\u9fa5]/.test(w);
    if (!hasCjk || w.length <= 8) {
      shortWords.push(w);
    } else {
      longWords.push(w);
    }
    if (hasCjk) {
      if (w.length === 1) {
        singleChars.push(w);
      } else {
        for (let i = 0; i < w.length; i++) {
          const ch = w[i];
          if (/[\u4e00-\u9fa5]/.test(ch)) singleChars.push(ch);
        }
        for (let i = 0; i < w.length - 1; i++) {
          bigrams.push(w.slice(i, i + 2));
        }
        if (w.length >= 3) {
          for (let i = 0; i < w.length - 2; i++) {
            trigrams.push(w.slice(i, i + 3));
          }
        }
      }
    }
  }
  return [...new Set([...shortWords, ...bigrams, ...trigrams, ...longWords, ...singleChars])].join(' ');
}

function fnv1a(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** 零外部密钥的本地确定性 128 维浮点特征向量，作为无 Embedding 接口时的默认后端。 */
export function embedTextLocally(text: string, dim = LOCAL_VECTOR_DIM): Float32Array {
  const vec = new Float32Array(dim);
  const tokens = buildSearchTokens(text).split(' ').filter(Boolean);
  if (tokens.length === 0) return vec;

  for (const tok of tokens) {
    const h1 = fnv1a(tok, 0x811c9dc5);
    const h2 = fnv1a(tok, 0x9e3779b1);
    const idx = h1 % dim;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    const weight = tok.length >= 2 ? 1.0 : 0.45;
    vec[idx] += sign * weight;
  }

  let normSq = 0;
  for (let i = 0; i < dim; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < dim; i++) vec[i] /= norm;
  }
  return vec;
}

export function quantizeInt8(vec: Float32Array | readonly number[]): { q: Int8Array; scale: number } {
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i++) {
    const a = Math.abs(vec[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const q = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    const v = Math.round(vec[i] / scale);
    q[i] = Math.max(-127, Math.min(127, v));
  }
  return { q, scale };
}

export function cosineInt8(a: Int8Array, b: Int8Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export async function embedText(
  text: string,
  opts?: { endpoint?: string; apiKey?: string; model?: string },
): Promise<{ modelId: string; q: Int8Array; scale: number }> {
  const endpoint = (opts?.endpoint || '').trim();
  const apiKey = (opts?.apiKey || '').trim();
  const model = (opts?.model || 'text-embedding-3-small').trim();

  // 允许本机无密钥（如 Ollama / vLLM）调用外部 Embedding 接口；仅在 apiKey 非空时附带 Bearer 头
  if (endpoint) {
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, input: text.slice(0, 4000) }),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
        const emb = data.data?.[0]?.embedding;
        if (Array.isArray(emb) && emb.length > 0) {
          const { q, scale } = quantizeInt8(emb);
          return { modelId: model, q, scale };
        }
      }
    } catch {
      // 网络失败时无缝回退至本地 Int8 向量
    }
  }

  const localVec = embedTextLocally(text);
  const { q, scale } = quantizeInt8(localVec);
  return { modelId: 'local-int8-128', q, scale };
}
