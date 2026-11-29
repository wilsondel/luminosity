import type { PoolClient } from "pg";
import type { Analysis } from "@/lib/analyze";
import { pool } from "@/lib/db";
import { chunkText, embedTexts, toVector } from "@/lib/embeddings";
import { extractPdfText } from "@/lib/pdf";
import { validateDocument, type Validation } from "@/lib/schemas";

/* ------------------------------------------------------------------ */
/* Errores con su código HTTP                                          */
/* ------------------------------------------------------------------ */

export class ConfirmError extends Error {
  constructor(
    message: string,
    public status: number,
    public errores?: Validation["errores"],
  ) {
    super(message);
  }
}

export type SavedDocument = {
  id: number;
  fileId: number;
  archivo: string;
  tipo: "factura" | "recibo" | "contrato";
  referencia: string | null;
  fecha: string | null;
  contraparte: string | null;
  monto: number | null;
  moneda: string | null;
  resumen: string | null;
  textoFuente: "pdf" | "ocr";
  caracteres: number;
  fragmentos: number;
  confirmadoEn: string;
};

/* ------------------------------------------------------------------ */
/* Texto del documento                                                 */
/* ------------------------------------------------------------------ */

/** Mínimo de caracteres alfanuméricos para considerar que el PDF trae capa de texto. */
const MIN_PDF_TEXT = 40;

/**
 * Texto para los embeddings: el texto embebido del PDF si existe (exacto y de
 * todas las páginas); si no (imágenes o PDF escaneado), la transcripción OCR del LLM.
 */
export async function documentText(
  data: Buffer,
  mimeType: string,
  analysis: Analysis,
): Promise<{ texto: string; fuente: "pdf" | "ocr" }> {
  if (mimeType === "application/pdf") {
    const pdfText = await extractPdfText(data);
    if (pdfText.replace(/[^\p{L}\p{N}]/gu, "").length >= MIN_PDF_TEXT) {
      return { texto: pdfText, fuente: "pdf" };
    }
  }
  const ocr = analysis.texto?.trim();
  if (ocr) return { texto: ocr, fuente: "ocr" };
  throw new ConfirmError(
    "No hay texto del documento. Vuelve a analizarlo para obtener la transcripción.",
    409,
  );
}

/* ------------------------------------------------------------------ */
/* Confirmar: datos estructurados + embeddings, en una transacción     */
/* ------------------------------------------------------------------ */

type D = Record<string, unknown>;
type Row = Record<string, unknown>;
const obj = (v: unknown) => (v ?? {}) as D;
const rows = (v: unknown) => (Array.isArray(v) ? (v as Row[]) : []);
const val = (v: unknown) => (v === undefined || v === "" ? null : v);

async function insert(client: PoolClient, table: string, values: Row) {
  const cols = Object.keys(values);
  await client.query(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
    cols.map((c) => val(values[c])),
  );
}

async function insertRows(client: PoolClient, table: string, documentoId: number, list: Row[]) {
  for (const [posicion, row] of list.entries()) {
    await insert(client, table, { documento_id: documentoId, posicion, ...row });
  }
}

export async function confirmDocument(fileId: number) {
  const { rows: found } = await pool.query<{ mime_type: string; data: Buffer; analysis: Analysis | null }>(
    "SELECT mime_type, data, analysis FROM files WHERE id = $1",
    [fileId],
  );
  const file = found[0];
  if (!file) throw new ConfirmError("No encontrado", 404);
  const a = file.analysis;
  if (!a) throw new ConfirmError("El archivo aún no ha sido analizado.", 409);
  if (a.tipo === "otro" || !a.datos) {
    throw new ConfirmError("Solo se pueden guardar facturas, recibos o contratos.", 409);
  }

  // 1. Solo datos válidos (se revalida en el servidor con las reglas vigentes).
  const validacion = validateDocument(a.tipo, a.datos);
  if (!validacion.valido) {
    throw new ConfirmError("Corrige los campos inválidos antes de confirmar.", 422, validacion.errores);
  }

  // 2. Texto y embeddings ANTES de abrir la transacción (llamadas de red lentas).
  const { texto, fuente } = await documentText(file.data, file.mime_type, a);
  const chunks = chunkText(texto);
  const vectors = await embedTexts(chunks);

  // 3. Escritura atómica: si algo falla no queda nada a medias.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Reconfirmar reemplaza la versión anterior (ON DELETE CASCADE limpia las tablas hijas).
    await client.query("DELETE FROM documentos WHERE file_id = $1", [fileId]);
    const { rows: ins } = await client.query<{ id: number }>(
      `INSERT INTO documentos (file_id, tipo, resumen, idioma, confianza, modelo, texto, texto_fuente)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [fileId, a.tipo, a.resumen, a.idioma, a.confianza, a.modelo, texto, fuente],
    );
    const id = ins[0].id;
    const d = a.datos as D;

    if (a.tipo === "factura") {
      const emisor = obj(d.emisor);
      const cliente = obj(d.cliente);
      await insert(client, "facturas", {
        documento_id: id,
        numero: d.numero,
        fecha_emision: d.fecha_emision,
        fecha_vencimiento: d.fecha_vencimiento,
        emisor_nombre: emisor.nombre,
        emisor_identificacion: emisor.identificacion,
        emisor_direccion: emisor.direccion,
        cliente_nombre: cliente.nombre,
        cliente_identificacion: cliente.identificacion,
        cliente_direccion: cliente.direccion,
        subtotal: d.subtotal,
        descuento: d.descuento,
        total: d.total,
        moneda: d.moneda,
        forma_pago: d.forma_pago,
      });
    } else if (a.tipo === "recibo") {
      const comercio = obj(d.comercio);
      await insert(client, "recibos", {
        documento_id: id,
        numero: d.numero,
        fecha: d.fecha,
        hora: d.hora,
        comercio_nombre: comercio.nombre,
        comercio_identificacion: comercio.identificacion,
        comercio_direccion: comercio.direccion,
        subtotal: d.subtotal,
        descuento: d.descuento,
        propina: d.propina,
        total: d.total,
        moneda: d.moneda,
        metodo_pago: d.metodo_pago,
      });
    } else {
      await insert(client, "contratos", {
        documento_id: id,
        titulo: d.titulo,
        tipo_contrato: d.tipo_contrato,
        lugar: d.lugar,
        fecha_firma: d.fecha_firma,
        fecha_inicio: d.fecha_inicio,
        fecha_fin: d.fecha_fin,
        duracion: d.duracion,
        objeto: d.objeto,
        valor: d.valor,
        moneda: d.moneda,
        forma_pago: d.forma_pago,
      });
      await insertRows(
        client,
        "contrato_partes",
        id,
        rows(d.partes).map((p) => ({ nombre: p.nombre, identificacion: p.identificacion, rol: p.rol })),
      );
      await insertRows(
        client,
        "contrato_clausulas",
        id,
        (Array.isArray(d.clausulas_clave) ? (d.clausulas_clave as string[]) : [])
          .filter((t) => typeof t === "string" && t.trim())
          .map((texto) => ({ texto })),
      );
    }

    if (a.tipo !== "contrato") {
      await insertRows(
        client,
        "documento_items",
        id,
        rows(d.items).map((it) => ({
          descripcion: it.descripcion,
          cantidad: it.cantidad,
          precio_unitario: it.precio_unitario,
          total: it.total,
        })),
      );
      await insertRows(
        client,
        "documento_impuestos",
        id,
        rows(d.impuestos).map((t) => ({ nombre: t.nombre, tasa: t.tasa, valor: t.valor })),
      );
    }

    for (const [posicion, contenido] of chunks.entries()) {
      await client.query(
        `INSERT INTO documento_chunks (documento_id, posicion, contenido, embedding)
         VALUES ($1, $2, $3, $4::vector)`,
        [id, posicion, contenido, toVector(vectors[posicion])],
      );
    }

    await client.query("COMMIT");
    const saved = await listDocuments(id);
    return saved[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/* ------------------------------------------------------------------ */
/* Consultas                                                           */
/* ------------------------------------------------------------------ */

/** Documentos guardados, leídos de las tablas estructuradas. */
export async function listDocuments(ids?: number | number[]): Promise<SavedDocument[]> {
  const { rows } = await pool.query<SavedDocument>(
    `SELECT d.id,
            d.file_id                                              AS "fileId",
            f.name                                                 AS archivo,
            d.tipo,
            COALESCE(fa.numero, r.numero, c.titulo)                AS referencia,
            COALESCE(fa.fecha_emision, r.fecha, c.fecha_firma)     AS fecha,
            COALESCE(fa.emisor_nombre, r.comercio_nombre,
              (SELECT string_agg(p.nombre, ' · ' ORDER BY p.posicion)
                 FROM contrato_partes p WHERE p.documento_id = d.id)) AS contraparte,
            COALESCE(fa.total, r.total, c.valor)::float8           AS monto,
            COALESCE(fa.moneda, r.moneda, c.moneda)                AS moneda,
            d.resumen,
            d.texto_fuente                                         AS "textoFuente",
            length(d.texto)                                        AS caracteres,
            (SELECT count(*) FROM documento_chunks k WHERE k.documento_id = d.id)::int AS fragmentos,
            d.confirmado_en                                        AS "confirmadoEn"
       FROM documentos d
       JOIN files f      ON f.id = d.file_id
       LEFT JOIN facturas  fa ON fa.documento_id = d.id
       LEFT JOIN recibos   r  ON r.documento_id  = d.id
       LEFT JOIN contratos c  ON c.documento_id  = d.id
      WHERE $1::int[] IS NULL OR d.id = ANY($1::int[])
      ORDER BY d.confirmado_en DESC, d.id DESC`,
    [ids === undefined ? null : Array.isArray(ids) ? ids : [ids]],
  );
  return rows;
}

export async function deleteDocument(id: number): Promise<boolean> {
  const { rowCount } = await pool.query("DELETE FROM documentos WHERE id = $1", [id]);
  return (rowCount ?? 0) > 0;
}
