import type { NextRequest } from "next/server";
import { pool } from "@/lib/db";
import type { Analysis } from "@/lib/analyze";
import { validateDocument } from "@/lib/schemas";

/**
 * Guarda los datos corregidos a mano. Se revalidan en el servidor y se
 * guardan aunque sigan teniendo errores (la respuesta indica cuáles).
 */
export async function PUT(request: NextRequest, ctx: RouteContext<"/api/files/[id]/analysis">) {
  const { id } = await ctx.params;
  if (!/^\d+$/.test(id)) return Response.json({ error: "No encontrado" }, { status: 404 });

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || typeof body.datos !== "object" || body.datos === null || Array.isArray(body.datos)) {
    return Response.json({ error: "Se esperaba { datos: {...} }" }, { status: 400 });
  }

  const { rows } = await pool.query<{ analysis: Analysis | null }>(
    "SELECT analysis FROM files WHERE id = $1",
    [id],
  );
  if (rows.length === 0) return Response.json({ error: "No encontrado" }, { status: 404 });
  const current = rows[0].analysis;
  if (!current) {
    return Response.json({ error: "El archivo aún no ha sido analizado." }, { status: 409 });
  }
  if (current.tipo === "otro") {
    return Response.json({ error: "Los documentos de tipo 'otro' no tienen campos editables." }, { status: 409 });
  }

  const updated: Analysis = {
    ...current,
    datos: body.datos,
    validacion: validateDocument(current.tipo, body.datos),
    editadoEn: new Date().toISOString(),
  };
  await pool.query("UPDATE files SET analysis = $1 WHERE id = $2", [JSON.stringify(updated), id]);
  return Response.json(updated);
}
