const EMBEDDINGS_URL = "https://openrouter.ai/api/v1/embeddings";
/** Debe coincidir con la columna `documento_chunks.embedding vector(1536)`. */
export const EMBEDDING_DIMENSIONS = 1536;
const BATCH = 64;

/** Falló la generación de embeddings. → 502 */
export class EmbeddingError extends Error {}

export const embeddingModel = () =>
  process.env.OPENROUTER_EMBEDDING_MODEL || "openai/text-embedding-3-small";

/* ------------------------------------------------------------------ */
/* Fragmentación del texto                                             */
/* ------------------------------------------------------------------ */

/**
 * Divide el texto en fragmentos de ~`size` caracteres respetando párrafos y
 * líneas, con `overlap` caracteres repetidos entre fragmentos consecutivos
 * para no cortar el contexto.
 */
export function chunkText(text: string, size = 1000, overlap = 150): string[] {
  const clean = text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!clean) return [];
  if (clean.length <= size) return [clean];

  // Piezas que caben en un fragmento: líneas, y si una línea es demasiado larga, palabras.
  const pieces: string[] = [];
  for (const line of clean.split("\n")) {
    if (line.length <= size) {
      pieces.push(line);
      continue;
    }
    let cur = "";
    // Palabras más largas que un fragmento (p. ej. URLs) se parten en trozos.
    const words = line.split(" ").flatMap((w) => w.match(new RegExp(`.{1,${size}}`, "g")) ?? []);
    for (const word of words) {
      if (cur && cur.length + 1 + word.length > size) {
        pieces.push(cur);
        cur = "";
      }
      cur = cur ? `${cur} ${word}` : word;
    }
    if (cur) pieces.push(cur);
  }

  const chunks: string[] = [];
  let cur = "";
  for (const piece of pieces) {
    if (cur && cur.length + 1 + piece.length > size) {
      chunks.push(cur.trim());
      // Solapamiento: cola del fragmento anterior, empezando en un límite de palabra.
      const tail = cur.slice(-overlap);
      const cut = tail.indexOf(" ");
      cur = cut >= 0 ? tail.slice(cut + 1) : "";
    }
    cur = cur ? `${cur}\n${piece}` : piece;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

/* ------------------------------------------------------------------ */
/* Embeddings vía OpenRouter                                           */
/* ------------------------------------------------------------------ */

export async function embedTexts(texts: string[]): Promise<number[][]> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new EmbeddingError("Falta OPENROUTER_API_KEY en .env.local");

  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const input = texts.slice(i, i + BATCH);
    let res: Response;
    try {
      res = await fetch(EMBEDDINGS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "X-Title": "Luminosity",
        },
        body: JSON.stringify({ model: embeddingModel(), input, dimensions: EMBEDDING_DIMENSIONS }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new EmbeddingError(`No se pudo contactar a OpenRouter (${(err as Error).message}).`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      throw new EmbeddingError(`Embeddings: ${body?.error?.message ?? `HTTP ${res.status}`}`);
    }
    const data: { index: number; embedding: number[] }[] = body?.data ?? [];
    if (data.length !== input.length) {
      throw new EmbeddingError(`Embeddings: se esperaban ${input.length} vectores y llegaron ${data.length}.`);
    }
    for (const d of [...data].sort((a, b) => a.index - b.index)) {
      if (!Array.isArray(d.embedding) || d.embedding.length !== EMBEDDING_DIMENSIONS) {
        throw new EmbeddingError(
          `Embeddings: dimensión ${d.embedding?.length} distinta de ${EMBEDDING_DIMENSIONS}.`,
        );
      }
      out.push(d.embedding);
    }
  }
  return out;
}

/** Formato de texto que acepta pgvector: "[0.1,0.2,…]". */
export const toVector = (v: number[]) => `[${v.join(",")}]`;
