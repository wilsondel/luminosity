/**
 * Preguntas de cálculo → SQL sobre las tablas estructuradas.
 *
 * Defensa en capas para ejecutar SQL generado por un LLM:
 *  1. Validación estática: una sola sentencia SELECT/WITH, sin palabras de escritura.
 *  2. Transacción READ ONLY + rol `luminosity_reader` (solo SELECT sobre las tablas
 *     estructuradas; sin acceso a binarios de archivos ni embeddings).
 *  3. statement_timeout y límite de filas.
 */
import { z } from "zod";
import { pool } from "@/lib/db";
import { chatCompletion, parseWith, toStrictSchema, type ChatMessage } from "@/lib/llm";

export const MAX_ROWS = 200;
const TIMEOUT_MS = 5000;

export class UnsafeSqlError extends Error {}

/* ------------------------------------------------------------------ */
/* Esquema que ve el modelo                                            */
/* ------------------------------------------------------------------ */

export const SCHEMA_DESCRIPTION = `
Tablas (PostgreSQL). Montos NUMERIC, fechas DATE, moneda CHAR(3) ISO (COP, USD…).

documentos(id, file_id, tipo, resumen, idioma, confianza, modelo, texto_fuente, confirmado_en TIMESTAMPTZ)
  -- un documento confirmado; tipo ∈ ('factura','recibo','contrato')
files(id, name, mime_type, created_at)   -- archivo original; documentos.file_id → files.id; name = nombre del archivo
facturas(documento_id PK→documentos.id, numero, fecha_emision, fecha_vencimiento,
         emisor_nombre, emisor_identificacion, emisor_direccion,
         cliente_nombre, cliente_identificacion, cliente_direccion,
         subtotal, descuento, total, moneda, forma_pago)
recibos(documento_id PK→documentos.id, numero, fecha, hora TIME, comercio_nombre, comercio_identificacion,
        comercio_direccion, subtotal, descuento, propina, total, moneda, metodo_pago)
contratos(documento_id PK→documentos.id, titulo, tipo_contrato, lugar, fecha_firma, fecha_inicio, fecha_fin,
          duracion, objeto, valor, moneda, forma_pago)
documento_items(documento_id→documentos.id, posicion, descripcion, cantidad, precio_unitario, total)
  -- ítems de facturas y recibos
documento_impuestos(documento_id→documentos.id, posicion, nombre, tasa, valor)
contrato_partes(documento_id→documentos.id, posicion, nombre, identificacion, rol)
contrato_clausulas(documento_id→documentos.id, posicion, texto)
`.trim();

const SQL_PROMPT = `Eres un experto en PostgreSQL. Escribe UNA consulta SQL de solo lectura que responda la pregunta del usuario sobre sus documentos.

${SCHEMA_DESCRIPTION}

Reglas:
- Solo SELECT (o WITH … SELECT). Una única sentencia, sin punto y coma final.
- Usa únicamente las tablas y columnas listadas.
- CITAS (obligatorio): si el resultado tiene una fila por documento, incluye la columna \`documento_id\`.
  Si agregas (SUM, COUNT, AVG…), incluye \`array_agg(DISTINCT <tabla>.documento_id) AS documento_ids\` con los documentos usados.
- Nunca sumes montos de monedas distintas: agrupa por moneda.
- Para buscar texto usa ILIKE con comodines (los nombres pueden variar en mayúsculas/acentos).
- Si la pregunta nombra algo con otras palabras (p. ej. "la cafetería", "el arriendo", "la papelería"), mira los
  VALORES EXISTENTES más abajo y filtra por el valor real que corresponda.
- "Hoy" es current_date. Redondea montos calculados a 2 decimales.
- Devuelve también una explicación corta en español de lo que calcula la consulta.`;

const sqlOutput = z.object({
  sql: z.string(),
  explicacion: z.string(),
});

/* ------------------------------------------------------------------ */
/* Validación estática                                                 */
/* ------------------------------------------------------------------ */

const FORBIDDEN =
  /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|call|do|execute|prepare|vacuum|analyze|cluster|reindex|refresh|listen|notify|lock|set|reset|comment|security|into)\b/i;

/** Devuelve la consulta normalizada o lanza UnsafeSqlError. */
export function assertSafeSelect(raw: string): string {
  let sql = raw.trim().replace(/;\s*$/, "").trim();
  if (/--|\/\*/.test(sql)) throw new UnsafeSqlError("La consulta no puede tener comentarios.");
  // Quitar literales de texto antes de buscar palabras/puntos y coma (pueden aparecer dentro de '…').
  const code = sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
  if (code.includes(";")) throw new UnsafeSqlError("Solo se permite una sentencia.");
  if (!/^(select|with)\b/i.test(code)) throw new UnsafeSqlError("Solo se permiten consultas SELECT.");
  const bad = code.match(FORBIDDEN);
  if (bad) throw new UnsafeSqlError(`Palabra no permitida en la consulta: ${bad[0].toUpperCase()}.`);
  if (/\bpg_\w+\s*\(/i.test(code)) throw new UnsafeSqlError("No se permiten funciones del sistema.");
  sql = sql.replace(/\s+$/, "");
  return sql;
}

/* ------------------------------------------------------------------ */
/* Ejecución de solo lectura                                           */
/* ------------------------------------------------------------------ */

export type SqlResult = { columnas: string[]; filas: Record<string, unknown>[]; total: number };

/**
 * Ejecuta una consulta ya validada con el rol de solo lectura, en una
 * transacción READ ONLY que siempre se revierte.
 */
let readerRole: Promise<boolean> | undefined;
/** Solo para tests: fuerza (o restablece con undefined) la disponibilidad del rol. */
export function setReaderRoleForTests(available: boolean | undefined) {
  readerRole = available === undefined ? undefined : Promise.resolve(available);
}
/** ¿Existe el rol de solo lectura y el usuario actual puede asumirlo? (se calcula una vez) */
export function readerRoleAvailable(): Promise<boolean> {
  readerRole ??= pool
    .query<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'luminosity_reader')
          AND pg_has_role(current_user, 'luminosity_reader', 'MEMBER') AS ok`,
    )
    .then((r) => r.rows[0].ok)
    .catch(() => false)
    .then((ok) => {
      if (!ok) console.warn("[text-to-sql] Rol luminosity_reader no disponible: se usan las vistas de `consulta` + READ ONLY.");
      return ok;
    });
  return readerRole;
}

/** Referencias con esquema explícito: saltarían el search_path de las vistas seguras. */
const QUALIFIED = /(^|[^\w$])"?(public|information_schema|pg_toast)"?\s*\./i;

export async function runReadOnly(sql: string): Promise<SqlResult> {
  if (QUALIFIED.test(sql.replace(/'(?:[^']|'')*'/g, "''"))) {
    throw new UnsafeSqlError("Usa los nombres de tabla sin prefijo de esquema.");
  }
  const useRole = await readerRoleAvailable();
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    if (useRole) await client.query("SET LOCAL ROLE luminosity_reader");
    // Solo las vistas de `consulta` (pg_catalog sigue disponible implícitamente).
    await client.query("SET LOCAL search_path = consulta");
    await client.query(`SET LOCAL statement_timeout = ${TIMEOUT_MS}`);
    const res = await client.query(`SELECT * FROM (${sql}\n) AS resultado LIMIT ${MAX_ROWS + 1}`);
    const filas = res.rows.slice(0, MAX_ROWS);
    return { columnas: res.fields.map((f) => f.name), filas, total: res.rows.length };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

/* ------------------------------------------------------------------ */
/* Catálogo de valores existentes                                      */
/* ------------------------------------------------------------------ */

const CATALOG_COLUMNS: [string, string][] = [
  ["documentos", "tipo"],
  ["facturas", "emisor_nombre"],
  ["facturas", "cliente_nombre"],
  ["facturas", "moneda"],
  ["recibos", "comercio_nombre"],
  ["recibos", "metodo_pago"],
  ["recibos", "moneda"],
  ["contratos", "titulo"],
  ["contratos", "tipo_contrato"],
  ["contrato_partes", "nombre"],
  ["contrato_partes", "rol"],
  ["documento_items", "descripcion"],
];
const CATALOG_LIMIT = 40;

/**
 * Valores distintos de las columnas de texto usadas en filtros, para que el modelo
 * pueda mapear "la cafetería" → recibos.comercio_nombre = 'CAFE AROMA'.
 */
export async function valueCatalog(): Promise<string> {
  const lines: string[] = [];
  for (const [table, column] of CATALOG_COLUMNS) {
    const { rows } = await pool.query<{ v: string }>(
      `SELECT DISTINCT ${column} AS v FROM ${table} WHERE ${column} IS NOT NULL ORDER BY 1 LIMIT ${CATALOG_LIMIT + 1}`,
    );
    if (rows.length === 0) continue;
    const values = rows.slice(0, CATALOG_LIMIT).map((r) => JSON.stringify(r.v));
    lines.push(`${table}.${column}: ${values.join(", ")}${rows.length > CATALOG_LIMIT ? ", …" : ""}`);
  }
  return lines.join("\n") || "(sin datos)";
}

/* ------------------------------------------------------------------ */
/* Generación con reintento                                            */
/* ------------------------------------------------------------------ */

export type SqlAnswerData = SqlResult & { sql: string; explicacion: string; intentos: number };

/** IDs de documento presentes en el resultado (columnas documento_id / documento_ids). */
export function documentIdsFrom(result: SqlResult): number[] {
  const ids = new Set<number>();
  for (const row of result.filas) {
    const single = row.documento_id;
    if (typeof single === "number") ids.add(single);
    const many = row.documento_ids;
    if (Array.isArray(many)) for (const v of many) if (typeof v === "number") ids.add(v);
  }
  return [...ids];
}

/**
 * Genera la consulta y la ejecuta. Si es insegura, falla al ejecutarse o no
 * incluye columnas de documento para citar, se le devuelve el problema al
 * modelo y se reintenta (máx. `maxAttempts`).
 */
export async function answerWithSql(
  question: string,
  history: ChatMessage[] = [],
  maxAttempts = 3,
): Promise<SqlAnswerData> {
  const messages: ChatMessage[] = [
    { role: "system", content: `${SQL_PROMPT}\n\nVALORES EXISTENTES:\n${await valueCatalog()}` },
    ...history,
    { role: "user", content: question },
  ];
  let lastError = "";
  let emptyChecked: string | null = null; // consulta que ya devolvió 0 filas y se pidió revisar

  for (let intento = 1; intento <= maxAttempts; intento++) {
    const { content } = await chatCompletion({
      messages,
      jsonSchema: { name: "consulta_sql", schema: toStrictSchema(sqlOutput) },
    });
    const { sql: raw, explicacion } = parseWith(sqlOutput, content);
    messages.push({ role: "assistant", content });

    let problem: string;
    try {
      const sql = assertSafeSelect(raw);
      const result = await runReadOnly(sql);
      const hasIdColumn = result.columnas.some((c) => c === "documento_id" || c === "documento_ids");
      if (result.filas.length === 0) {
        // 0 filas puede ser la respuesta correcta… o un filtro mal elegido. Se pide revisar una vez.
        const filtered = /\bwhere\b|\bhaving\b/i.test(sql);
        if (!filtered || emptyChecked !== null || intento === maxAttempts || sql === emptyChecked) {
          return { ...result, sql, explicacion, intentos: intento };
        }
        emptyChecked = sql;
        problem =
          "La consulta devolvió 0 filas. Revisa los filtros contra los VALORES EXISTENTES; si de verdad no hay datos, devuelve la misma consulta.";
      } else if (hasIdColumn) {
        return { ...result, sql, explicacion, intentos: intento };
      } else {
        problem = "El resultado no incluye `documento_id` ni `documento_ids`, necesarios para citar los documentos.";
      }
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    lastError = problem;
    messages.push({
      role: "user",
      content: `La consulta no sirvió: ${problem}\nCorrígela y devuelve una nueva consulta.`,
    });
  }
  throw new UnsafeSqlError(`No pude generar una consulta válida (${lastError}).`);
}
