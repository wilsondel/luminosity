import type { NextRequest } from "next/server";
import { deleteDocument } from "@/lib/documents";

/** Quita el documento guardado (datos estructurados + embeddings). El archivo se conserva. */
export async function DELETE(_req: NextRequest, ctx: RouteContext<"/api/documents/[id]">) {
  const { id } = await ctx.params;
  if (!/^\d+$/.test(id) || !(await deleteDocument(Number(id)))) {
    return Response.json({ error: "No encontrado" }, { status: 404 });
  }
  return new Response(null, { status: 204 });
}
