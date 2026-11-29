import { z } from "zod";
import { ask } from "@/lib/chat";
import { EmbeddingError } from "@/lib/embeddings";
import { LlmError } from "@/lib/llm";
import { UnsafeSqlError } from "@/lib/text-to-sql";

export const maxDuration = 120;

const body = z.object({
  pregunta: z.string().trim().min(1, "Escribe una pregunta").max(2000, "Pregunta demasiado larga"),
  historial: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(8000) }))
    .max(40)
    .default([]),
});

export async function POST(request: Request) {
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: parsed.error.issues[0]?.message ?? "Petición inválida" }, { status: 400 });
  }

  try {
    return Response.json(await ask(parsed.data.pregunta, parsed.data.historial));
  } catch (err) {
    if (err instanceof UnsafeSqlError || err instanceof LlmError || err instanceof EmbeddingError) {
      return Response.json({ error: err.message }, { status: 502 });
    }
    console.error("[chat]", err);
    return Response.json({ error: "No se pudo responder la pregunta." }, { status: 500 });
  }
}
