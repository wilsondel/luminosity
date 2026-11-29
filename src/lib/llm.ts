/** Cliente mínimo de chat completions de OpenRouter, compartido por el análisis y el chat. */
import { z } from "zod";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

/** Falló la llamada al LLM o su respuesta no tiene la forma esperada. → 502 */
export class LlmError extends Error {}

export const chatModel = () => process.env.OPENROUTER_MODEL || "deepseek/deepseek-v4.1-flash";

type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
export type ChatMessage = { role: "system" | "user" | "assistant"; content: string | ContentPart[] };

type Options = {
  messages: ChatMessage[];
  temperature?: number;
  /** Salida estructurada: nombre + JSON Schema estricto. */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  timeoutMs?: number;
};

export async function chatCompletion({
  messages,
  temperature = 0,
  jsonSchema,
  timeoutMs = 120_000,
}: Options): Promise<{ content: string; model: string }> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new LlmError("Falta OPENROUTER_API_KEY en .env.local");
  const model = chatModel();

  let res: Response;
  try {
    res = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "Luminosity",
      },
      body: JSON.stringify({
        model,
        temperature,
        messages,
        ...(jsonSchema && {
          response_format: {
            type: "json_schema",
            json_schema: { name: jsonSchema.name, strict: true, schema: jsonSchema.schema },
          },
          provider: { require_parameters: true },
        }),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new LlmError(`No se pudo contactar a OpenRouter (${(err as Error).message}).`);
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new LlmError(`OpenRouter: ${body?.error?.message ?? `HTTP ${res.status}`}`);
  }
  const content: string | undefined = body?.choices?.[0]?.message?.content;
  if (!content) throw new LlmError("El modelo no devolvió contenido.");
  return { content, model: body.model ?? model };
}

export function parseJson(content: string): unknown {
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new LlmError("El modelo devolvió un JSON inválido.");
  }
}

/** Parsea y valida la respuesta con un esquema Zod. */
export function parseWith<T>(schema: z.ZodType<T>, content: string): T {
  const parsed = schema.safeParse(parseJson(content));
  if (!parsed.success) {
    throw new LlmError(
      `La respuesta del modelo no cumple el esquema: ${parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join(".") || "(raíz)"} ${i.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}

/** JSON Schema estricto (sin $schema) a partir de un esquema Zod. */
export function toStrictSchema(schema: z.ZodType): Record<string, unknown> {
  const out: Record<string, unknown> = z.toJSONSchema(schema, { target: "draft-7" });
  delete out.$schema;
  return out;
}
