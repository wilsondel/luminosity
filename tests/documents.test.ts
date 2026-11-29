/**
 * Confirmación de documentos: datos estructurados en tablas de PostgreSQL y
 * texto como embeddings en pgvector. OpenRouter (chat + embeddings) está simulado.
 */
import { PDFDocument } from "pdf-lib";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "@/lib/db";
import { chunkText, toVector } from "@/lib/embeddings";
import {
  analyze,
  confirm,
  deleteFile,
  fakeEmbedding,
  list,
  listSaved,
  mockOpenRouter,
  removeSaved,
  resetDb,
  saveDatos,
  upload,
} from "./helpers/api";
import {
  CONTRATO,
  FACTURA_COMPLETA,
  contratoDatos,
  facturaDatos,
  llmOutputFor,
  makePdf,
  makeReceiptPng,
  reciboDatos,
} from "./helpers/fixtures";

beforeEach(resetDb);
afterEach(() => vi.restoreAllMocks());
afterAll(() => pool.end());

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await pool.query(sql, params)).rows as T[];
const count = async (table: string) => Number((await q<{ n: string }>(`SELECT count(*) n FROM ${table}`))[0].n);

/** Sube + analiza (LLM simulado) y devuelve el id del archivo. */
async function analyzed(
  tipo: "factura" | "recibo" | "contrato" | "otro",
  datos: unknown,
  file?: { bytes: Uint8Array | Buffer; name: string; type: string },
  extra: Record<string, unknown> = {},
) {
  const llm = mockOpenRouter(() => ({ ...llmOutputFor(tipo, datos), ...extra }));
  const f = file ?? { bytes: await makePdf([FACTURA_COMPLETA]), name: "doc.pdf", type: "application/pdf" };
  const { body } = await upload(f.bytes, f.name, f.type);
  const res = await analyze(body.id);
  expect(res.status).toBe(200);
  return { id: body.id as number, llm };
}

/* ================================================================== */

describe("Fragmentación del texto (chunkText)", () => {
  it("texto vacío → sin fragmentos", () => {
    expect(chunkText("   \n\n  ")).toEqual([]);
  });

  it("texto corto → un solo fragmento con espacios normalizados", () => {
    expect(chunkText("  Hola    mundo \r\n\n\n\nAdiós ")).toEqual(["Hola mundo\n\nAdiós"]);
  });

  it("texto largo → fragmentos ≤ tamaño, con solapamiento y sin perder líneas", () => {
    const lines = Array.from({ length: 60 }, (_, i) => `Línea ${i + 1}: cláusula de prueba con algo de texto.`);
    const chunks = chunkText(lines.join("\n"), 300, 60);

    expect(chunks.length).toBeGreaterThan(5);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(300 + 60);
    for (const line of lines) expect(chunks.some((c) => c.includes(line))).toBe(true);
    // El final de cada fragmento reaparece al inicio del siguiente
    for (let i = 1; i < chunks.length; i++) {
      const firstLine = chunks[i].split("\n")[0];
      expect(chunks[i - 1]).toContain(firstLine);
    }
  });

  it("una palabra más larga que el fragmento se parte en vez de perderse", () => {
    const url = "https://example.com/" + "x".repeat(500);
    const chunks = chunkText(url, 200, 20);
    expect(chunks.join("").replace(/\s/g, "")).toContain("x".repeat(150));
    expect(chunks.every((c) => c.length <= 220)).toBe(true);
  });
});

/* ================================================================== */

describe("Confirmar → tablas estructuradas + pgvector", () => {
  it("factura PDF válida: guarda factura, ítems, impuestos y embeddings del texto del PDF", async () => {
    const { id, llm } = await analyzed("factura", facturaDatos());

    const { status, body } = await confirm(id);

    expect(status).toBe(201);
    expect(body).toMatchObject({
      fileId: id,
      tipo: "factura",
      referencia: "FE-10234",
      fecha: "2026-11-15",
      contraparte: "Papeleria El Sol S.A.S.",
      monto: 101150,
      moneda: "COP",
      textoFuente: "pdf",
    });

    const [doc] = await q("SELECT * FROM documentos");
    expect(doc).toMatchObject({ file_id: id, tipo: "factura", texto_fuente: "pdf", idioma: "es" });
    expect(doc.texto).toContain("FE-10234"); // texto real del PDF, no el OCR simulado
    expect(doc.texto).not.toContain("Transcripción OCR");

    const [fa] = await q("SELECT *, total::float8 AS total, subtotal::float8 AS subtotal FROM facturas");
    expect(fa).toMatchObject({
      documento_id: doc.id,
      numero: "FE-10234",
      fecha_emision: "2026-11-15",
      fecha_vencimiento: "2026-12-15",
      emisor_nombre: "Papeleria El Sol S.A.S.",
      emisor_identificacion: "900.123.456-7",
      cliente_nombre: "Juan Perez",
      cliente_direccion: null,
      subtotal: 85000,
      descuento: null,
      total: 101150,
      moneda: "COP",
    });

    const items = await q("SELECT posicion, descripcion, cantidad::float8 c, precio_unitario::float8 p, total::float8 t FROM documento_items ORDER BY posicion");
    expect(items).toEqual([
      { posicion: 0, descripcion: "Resma papel carta", c: 3, p: 18000, t: 54000 },
      { posicion: 1, descripcion: "Boligrafos x12", c: 2, p: 15500, t: 31000 },
    ]);
    expect(await q("SELECT nombre, tasa::float8 tasa, valor::float8 valor FROM documento_impuestos")).toEqual([
      { nombre: "IVA", tasa: 19, valor: 16150 },
    ]);

    // Embeddings: un vector de 1536 dimensiones por fragmento del texto
    const chunks = await q<{ contenido: string; dims: number }>(
      "SELECT contenido, vector_dims(embedding) dims FROM documento_chunks ORDER BY posicion",
    );
    expect(chunks.length).toBe(body.fragmentos);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c.dims === 1536)).toBe(true);
    expect(llm.embedCalls).toHaveLength(1);
    expect(llm.embedCalls[0]).toMatchObject({ model: "openai/text-embedding-3-small", dimensions: 1536 });
    expect(llm.embedCalls[0].input).toEqual(chunks.map((c) => c.contenido));
  });

  it("recibo PNG: el texto viene de la transcripción OCR del modelo", async () => {
    const { id } = await analyzed("recibo", reciboDatos(), {
      bytes: makeReceiptPng(),
      name: "recibo.png",
      type: "image/png",
    });

    const { status, body } = await confirm(id);

    expect(status).toBe(201);
    expect(body).toMatchObject({ tipo: "recibo", referencia: "000482", contraparte: "CAFE AROMA", monto: 24140, textoFuente: "ocr" });
    const [r] = await q("SELECT fecha, hora, propina::float8 propina, metodo_pago FROM recibos");
    expect(r).toEqual({ fecha: "2026-11-20", hora: "08:42:00", propina: 2000, metodo_pago: "Tarjeta debito" });
    expect(await count("documento_items")).toBe(2);
    expect((await q("SELECT texto FROM documentos"))[0].texto).toMatch(/^Transcripción OCR/);
  });

  it("PDF escaneado (sin capa de texto) → usa el OCR del modelo", async () => {
    const doc = await PDFDocument.create();
    const png = await doc.embedPng(makeReceiptPng());
    doc.addPage([420, 520]).drawImage(png, { x: 0, y: 0, width: 420, height: 520 });
    const { id } = await analyzed("recibo", reciboDatos(), {
      bytes: await doc.save(),
      name: "escaneo.pdf",
      type: "application/pdf",
    });

    const { status, body } = await confirm(id);

    expect(status).toBe(201);
    expect(body.textoFuente).toBe("ocr");
  });

  it("contrato: guarda partes y cláusulas, sin ítems", async () => {
    const { id } = await analyzed("contrato", contratoDatos(), {
      bytes: await makePdf([CONTRATO]),
      name: "contrato.pdf",
      type: "application/pdf",
    });

    const { status, body } = await confirm(id);

    expect(status).toBe(201);
    expect(body).toMatchObject({
      tipo: "contrato",
      referencia: "CONTRATO DE ARRENDAMIENTO DE VIVIENDA URBANA",
      fecha: "2026-10-01",
      contraparte: "Maria Gomez Ruiz · Carlos Diaz Lopez",
      monto: 2500000,
    });
    expect(await q("SELECT posicion, nombre, rol FROM contrato_partes ORDER BY posicion")).toEqual([
      { posicion: 0, nombre: "Maria Gomez Ruiz", rol: "Arrendador" },
      { posicion: 1, nombre: "Carlos Diaz Lopez", rol: "Arrendatario" },
    ]);
    expect(await count("contrato_clausulas")).toBe(1);
    expect(await count("documento_items")).toBe(0);
    const [c] = await q("SELECT fecha_inicio, fecha_fin FROM contratos");
    expect(c).toEqual({ fecha_inicio: "2026-10-01", fecha_fin: "2027-09-30" });
  });

  it("datos inválidos → 422 con los errores; no se guarda nada ni se generan embeddings", async () => {
    const { id, llm } = await analyzed("factura", { ...facturaDatos(), numero: null, total: null });

    const { status, body } = await confirm(id);

    expect(status).toBe(422);
    expect(body.errores).toEqual({ numero: "Campo requerido", total: "Campo requerido" });
    expect(await count("documentos")).toBe(0);
    expect(llm.embedCalls).toHaveLength(0);
  });

  it("corregir los campos y luego confirmar → se guarda", async () => {
    const { id } = await analyzed("factura", { ...facturaDatos(), numero: null });
    expect((await confirm(id)).status).toBe(422);

    await saveDatos(id, { datos: facturaDatos() });
    const { status } = await confirm(id);

    expect(status).toBe(201);
    expect((await q("SELECT numero FROM facturas"))[0].numero).toBe("FE-10234");
  });

  it("volver a confirmar reemplaza la versión anterior (sin duplicados)", async () => {
    const { id } = await analyzed("factura", facturaDatos());
    const first = (await confirm(id)).body;

    await saveDatos(id, { datos: { ...facturaDatos(), numero: "FE-99999", forma_pago: "Contado" } });
    const { status, body } = await confirm(id);

    expect(status).toBe(201);
    expect(body.id).not.toBe(first.id);
    expect(await count("documentos")).toBe(1);
    expect(await count("facturas")).toBe(1);
    expect(await count("documento_items")).toBe(2);
    expect(await q("SELECT numero, forma_pago FROM facturas")).toEqual([{ numero: "FE-99999", forma_pago: "Contado" }]);
    expect(Number((await q<{ n: string }>("SELECT count(DISTINCT documento_id) n FROM documento_chunks"))[0].n)).toBe(1);
  });

  it("si falla la escritura, la transacción se revierte y se conserva la versión anterior", async () => {
    const { id } = await analyzed("factura", facturaDatos());
    expect((await confirm(id)).status).toBe(201);

    // Valores válidos para Zod pero que desbordan NUMERIC(16,2) en PostgreSQL
    const huge = 1e15;
    await saveDatos(id, {
      datos: {
        ...facturaDatos(),
        numero: "NO-DEBE-QUEDAR",
        items: [{ descripcion: "Algo carísimo", cantidad: 1, precio_unitario: huge, total: huge }],
        subtotal: huge,
        impuestos: [],
        total: huge,
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { status } = await confirm(id);

    expect(status).toBe(500);
    expect(await q("SELECT numero FROM facturas")).toEqual([{ numero: "FE-10234" }]);
    expect(await count("documentos")).toBe(1);
  });

  it("error del servicio de embeddings → 502 y no se guarda nada", async () => {
    const { id } = await analyzed("factura", facturaDatos());
    mockOpenRouter(
      () => null,
      () => Response.json({ error: { message: "Embedding provider unavailable" } }, { status: 503 }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { status, body } = await confirm(id);

    expect(status).toBe(502);
    expect(body.error).toBe("Embeddings: Embedding provider unavailable");
    expect(await count("documentos")).toBe(0);
  });

  it("embeddings con dimensión incorrecta → 502 y no se guarda nada", async () => {
    const { id } = await analyzed("factura", facturaDatos());
    mockOpenRouter(
      () => null,
      (b) => b.input.map(() => [0.1, 0.2, 0.3]),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { status, body } = await confirm(id);

    expect(status).toBe(502);
    expect(body.error).toMatch(/dimensión 3 distinta de 1536/);
    expect(await count("documentos")).toBe(0);
  });

  it("imagen sin transcripción OCR (análisis antiguo) → 409 pide reanalizar", async () => {
    const { id } = await analyzed(
      "recibo",
      reciboDatos(),
      { bytes: makeReceiptPng(), name: "r.png", type: "image/png" },
      { texto: "" },
    );
    const { status, body } = await confirm(id);
    expect(status).toBe(409);
    expect(body.error).toMatch(/Vuelve a analizarlo/);
  });

  it.each([
    ["sin analizar", async () => (await upload(await makePdf([FACTURA_COMPLETA]), "a.pdf", "application/pdf")).body.id, 409],
    ["tipo 'otro'", async () => (await analyzed("otro", null)).id, 409],
    ["inexistente", async () => 999, 404],
  ])("no confirmable: %s → %i", async (_label, makeId, expected) => {
    const id = await makeId();
    expect((await confirm(id)).status).toBe(expected);
  });
});

/* ================================================================== */

describe("Lista de documentos guardados", () => {
  async function confirmAll() {
    const f = await analyzed("factura", facturaDatos());
    await confirm(f.id);
    const c = await analyzed("contrato", contratoDatos(), {
      bytes: await makePdf([CONTRATO]),
      name: "contrato.pdf",
      type: "application/pdf",
    });
    await confirm(c.id);
    return { facturaFile: f.id, contratoFile: c.id };
  }

  it("lista los documentos confirmados, el más reciente primero, leídos de las tablas", async () => {
    await confirmAll();
    const docs = await listSaved();
    expect(docs.map((d: { tipo: string }) => d.tipo)).toEqual(["contrato", "factura"]);
    expect(docs[1]).toMatchObject({
      archivo: "doc.pdf",
      referencia: "FE-10234",
      monto: 101150,
      moneda: "COP",
      textoFuente: "pdf",
    });
    expect(docs[1].fragmentos).toBeGreaterThan(0);
    expect(docs[1].caracteres).toBeGreaterThan(100);
  });

  it("el listado de archivos indica cuáles están confirmados", async () => {
    const { facturaFile } = await confirmAll();
    const pendiente = await analyzed("factura", facturaDatos());
    const files = await list();
    const byId = Object.fromEntries(files.map((f: { id: number }) => [f.id, f]));
    expect(byId[facturaFile].documento).toMatchObject({ id: expect.any(Number), confirmadoEn: expect.any(String) });
    expect(byId[pendiente.id].documento).toBeNull();
  });

  it("quitar un documento guardado borra sus datos y embeddings pero conserva el archivo", async () => {
    const { facturaFile } = await confirmAll();
    const factura = (await listSaved()).find((d: { tipo: string }) => d.tipo === "factura");

    expect((await removeSaved(factura.id)).status).toBe(204);

    expect(await listSaved()).toHaveLength(1);
    expect(await count("facturas")).toBe(0);
    expect(await count("documento_items")).toBe(0);
    expect(Number((await q<{ n: string }>("SELECT count(*) n FROM documento_chunks WHERE documento_id = $1", [factura.id]))[0].n)).toBe(0);
    expect((await list()).some((f: { id: number }) => f.id === facturaFile)).toBe(true);
    expect((await removeSaved(factura.id)).status).toBe(404);
  });

  it("eliminar el archivo elimina también su documento guardado", async () => {
    const { contratoFile } = await confirmAll();
    await deleteFile(contratoFile);
    expect((await listSaved()).map((d: { tipo: string }) => d.tipo)).toEqual(["factura"]);
    expect(await count("contrato_partes")).toBe(0);
  });

  it("los embeddings guardados se pueden buscar por similitud de coseno (pgvector)", async () => {
    await confirmAll();
    const [target] = await q<{ documento_id: number; contenido: string }>(
      `SELECT k.documento_id, k.contenido FROM documento_chunks k
         JOIN documentos d ON d.id = k.documento_id WHERE d.tipo = 'contrato' LIMIT 1`,
    );
    const [nearest] = await q<{ documento_id: number; distancia: number }>(
      `SELECT documento_id, embedding <=> $1::vector AS distancia
         FROM documento_chunks ORDER BY embedding <=> $1::vector LIMIT 1`,
      [toVector(fakeEmbedding(target.contenido))],
    );
    expect(nearest.documento_id).toBe(target.documento_id);
    expect(nearest.distancia).toBeCloseTo(0, 5);
  });
});
