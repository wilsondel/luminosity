import { connection } from "next/server";
import { pool, type FileMeta } from "@/lib/db";
import { checkUpload } from "@/lib/upload";

const META_COLUMNS = `id, name, mime_type AS "mimeType", size, created_at AS "createdAt", analysis`;
/** Documento confirmado del archivo (si lo hay). */
const DOCUMENTO = `(SELECT json_build_object('id', d.id, 'confirmadoEn', d.confirmado_en)
                     FROM documentos d WHERE d.file_id = files.id) AS documento`;

export async function GET() {
  await connection();
  const { rows } = await pool.query<FileMeta>(
    `SELECT ${META_COLUMNS}, ${DOCUMENTO} FROM files ORDER BY created_at DESC, id DESC LIMIT 50`,
  );
  return Response.json(rows);
}

export async function POST(request: Request) {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return Response.json({ error: "Se esperaba multipart/form-data." }, { status: 400 });
  }
  const file = form.get("file");

  const pre = checkUpload(file);
  if (!pre.ok) return Response.json({ error: pre.error }, { status: pre.status });

  const f = file as File;
  const data = Buffer.from(await f.arrayBuffer());
  const check = checkUpload(f, data);
  if (!check.ok) return Response.json({ error: check.error }, { status: check.status });

  const { rows } = await pool.query<FileMeta>(
    `INSERT INTO files (name, mime_type, size, data) VALUES ($1, $2, $3, $4)
     RETURNING ${META_COLUMNS}, NULL::json AS documento`,
    [f.name, f.type, f.size, data],
  );
  return Response.json(rows[0], { status: 201 });
}
