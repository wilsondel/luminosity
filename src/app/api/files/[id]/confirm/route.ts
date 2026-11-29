import type { NextRequest } from "next/server";
import { ConfirmError, confirmDocument } from "@/lib/documents";
import { EmbeddingError } from "@/lib/embeddings";
import { DocumentReadError } from "@/lib/pdf";

export const maxDuration = 120;

/**
 * Confirma el análisis de un archivo: guarda los datos en las tablas
 * estructuradas y el texto como embeddings (pgvector), todo en una transacción.
 */
export async function POST(_req: NextRequest, ctx: RouteContext<"/api/files/[id]/confirm">) {
  const { id } = await ctx.params;
  if (!/^\d+$/.test(id)) return Response.json({ error: "No encontrado" }, { status: 404 });

  try {
    const documento = await confirmDocument(Number(id));
    return Response.json(documento, { status: 201 });
  } catch (err) {
    if (err instanceof ConfirmError) {
      return Response.json({ error: err.message, errores: err.errores }, { status: err.status });
    }
    if (err instanceof DocumentReadError) {
      return Response.json({ error: err.message }, { status: 422 });
    }
    console.error(`[confirm ${id}]`, err);
    const status = err instanceof EmbeddingError ? 502 : 500;
    const message = err instanceof EmbeddingError ? err.message : "No se pudo guardar el documento.";
    return Response.json({ error: message }, { status });
  }
}
