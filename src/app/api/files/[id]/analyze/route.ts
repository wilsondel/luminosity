import type { NextRequest } from "next/server";
import { pool } from "@/lib/db";
import { analyzeDocument, DocumentReadError } from "@/lib/analyze";

export const maxDuration = 120;

export async function POST(_req: NextRequest, ctx: RouteContext<"/api/files/[id]/analyze">) {
  const { id } = await ctx.params;
  if (!/^\d+$/.test(id)) return Response.json({ error: "No encontrado" }, { status: 404 });

  const { rows } = await pool.query<{ mime_type: string; data: Buffer }>(
    "SELECT mime_type, data FROM files WHERE id = $1",
    [id],
  );
  const file = rows[0];
  if (!file) return Response.json({ error: "No encontrado" }, { status: 404 });

  try {
    const analysis = await analyzeDocument(file.data, file.mime_type);
    await pool.query("UPDATE files SET analysis = $1 WHERE id = $2", [
      JSON.stringify(analysis),
      id,
    ]);
    return Response.json(analysis);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Error desconocido";
    const status = err instanceof DocumentReadError ? 422 : 502;
    if (status === 502) console.error(`[analyze ${id}]`, err);
    return Response.json({ error: message }, { status });
  }
}
