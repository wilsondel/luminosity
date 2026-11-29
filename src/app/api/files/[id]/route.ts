import type { NextRequest } from "next/server";
import { pool } from "@/lib/db";

export async function GET(_req: NextRequest, ctx: RouteContext<"/api/files/[id]">) {
  const { id } = await ctx.params;
  if (!/^\d+$/.test(id)) {
    return new Response("Not found", { status: 404 });
  }

  const { rows } = await pool.query<{ name: string; mime_type: string; data: Buffer }>(
    "SELECT name, mime_type, data FROM files WHERE id = $1",
    [id],
  );
  const file = rows[0];
  if (!file) return new Response("Not found", { status: 404 });

  const headers: Record<string, string> = {
    "Content-Type": file.mime_type,
    "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  };
  // SVGs can carry scripts; sandbox them if opened directly.
  // (Not applied to PDFs: browsers refuse to render PDFs in sandboxed contexts.)
  if (file.mime_type === "image/svg+xml") {
    headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
  }

  return new Response(new Uint8Array(file.data), { headers });
}

export async function DELETE(_req: NextRequest, ctx: RouteContext<"/api/files/[id]">) {
  const { id } = await ctx.params;
  if (!/^\d+$/.test(id)) return new Response(null, { status: 404 });
  await pool.query("DELETE FROM files WHERE id = $1", [id]);
  return new Response(null, { status: 204 });
}
