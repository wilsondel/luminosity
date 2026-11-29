/**
 * Chat: router semántico/SQL, búsqueda en pgvector, text-to-SQL seguro y citas.
 * OpenRouter (chat + embeddings) está simulado; la BD y pgvector son reales.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "@/lib/db";
import {
  assertSafeSelect,
  MAX_ROWS,
  readerRoleAvailable,
  runReadOnly,
  setReaderRoleForTests,
  UnsafeSqlError,
} from "@/lib/text-to-sql";
import {
  analyze,
  askChat,
  confirm,
  fakeEmbedding,
  mockOpenRouter,
  resetDb,
  upload,
  type OpenRouterBody,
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

afterEach(() => vi.restoreAllMocks());
afterAll(() => pool.end());

type Docs = { factura: number; recibo: number; contrato: number };
let docs: Docs;

/** Confirma una factura, un recibo y un contrato (LLM y embeddings simulados). */
async function seed(): Promise<Docs> {
  const out: Partial<Docs> = {};
  const items: [keyof Docs, object, Uint8Array | Buffer, string, string][] = [
    ["factura", facturaDatos(), await makePdf([FACTURA_COMPLETA]), "factura.pdf", "application/pdf"],
    ["recibo", reciboDatos(), makeReceiptPng(), "recibo.png", "image/png"],
    ["contrato", contratoDatos(), await makePdf([CONTRATO]), "contrato.pdf", "application/pdf"],
  ];
  for (const [tipo, datos, bytes, name, type] of items) {
    mockOpenRouter(() => llmOutputFor(tipo, datos));
    const { body: file } = await upload(bytes, name, type);
    await analyze(file.id);
    const res = await confirm(file.id);
    expect(res.status).toBe(201);
    out[tipo] = res.body.id;
    vi.restoreAllMocks();
  }
  return out as Docs;
}

const chunkOf = async (documentoId: number) =>
  (await pool.query("SELECT contenido FROM documento_chunks WHERE documento_id = $1 ORDER BY posicion LIMIT 1", [documentoId]))
    .rows[0].contenido as string;
const facturasCount = async () => Number((await pool.query("SELECT count(*) n FROM facturas")).rows[0].n);

/**
 * Simula los tres usos del LLM en el chat:
 *  - router (response_format "ruta")
 *  - generador SQL (response_format "consulta_sql", una respuesta por intento)
 *  - respuesta final (sin response_format)
 * y los embeddings de la pregunta (`questionVector`).
 */
function mockChat(opts: {
  route: { modo: "sql" | "semantica"; pregunta: string };
  sql?: string[];
  answer?: (body: OpenRouterBody) => string;
  questionVector?: number[];
}) {
  const sqlQueue = [...(opts.sql ?? [])];
  return mockOpenRouter(
    (body) => {
      const name = body.response_format?.json_schema.name;
      if (name === "ruta") return { ...opts.route, motivo: "test" };
      if (name === "consulta_sql") {
        const sql = sqlQueue.shift();
        if (!sql) throw new Error("No quedan consultas simuladas");
        return { sql, explicacion: "consulta de prueba" };
      }
      return opts.answer?.(body) ?? "Respuesta [1]";
    },
    (b) => b.input.map((t) => opts.questionVector ?? fakeEmbedding(t)),
  );
}

const lastUserMessage = (body: OpenRouterBody) => String(body.messages.at(-1)!.content);

/* ================================================================== */

describe("Seguridad del SQL generado", () => {
  it.each([
    "SELECT * FROM facturas",
    "select total from facturas;",
    "WITH t AS (SELECT total FROM facturas) SELECT sum(total) FROM t",
    "SELECT numero FROM facturas WHERE emisor_nombre ILIKE '%delete; drop%'",
    "SELECT documento_id FROM facturas ORDER BY total DESC OFFSET 1",
  ])("acepta: %s", (sql) => {
    expect(() => assertSafeSelect(sql)).not.toThrow();
  });

  it.each([
    ["DELETE FROM facturas", /Solo se permiten consultas SELECT/],
    ["SELECT 1; DROP TABLE facturas", /una sentencia/],
    ["WITH d AS (DELETE FROM facturas RETURNING *) SELECT * FROM d", /DELETE/],
    ["SELECT * INTO copia FROM facturas", /INTO/],
    ["SELECT 1 -- comentario", /comentarios/],
    ["SELECT /* x */ 1", /comentarios/],
    ["SELECT pg_sleep(10)", /funciones del sistema/],
    ["SELECT * FROM facturas FOR UPDATE", /UPDATE/],
    ["UPDATE facturas SET total = 0", /SELECT/],
  ])("rechaza: %s", (sql, msg) => {
    expect(() => assertSafeSelect(sql)).toThrow(UnsafeSqlError);
    expect(() => assertSafeSelect(sql)).toThrow(msg);
  });

  describe("ejecución con rol de solo lectura (aunque se salte la validación)", () => {
    beforeEach(async () => {
      await resetDb();
      docs = await seed();
    });

    it("no puede modificar datos", async () => {
      // Capa 1: al ir envuelta en una subconsulta, un DELETE en un WITH ni siquiera es válido.
      await expect(runReadOnly("WITH d AS (DELETE FROM facturas RETURNING *) SELECT * FROM d")).rejects.toThrow(
        /data-modifying statement/,
      );
      // Capas 2 y 3: lo que sí cabe en un SELECT y escribe (secuencias, objetos grandes)
      // lo bloquean la transacción READ ONLY y el rol sin permisos.
      await expect(runReadOnly("SELECT nextval('public.documentos_id_seq') AS documento_id")).rejects.toThrow(
        /read-only|permission denied/,
      );
      await expect(runReadOnly("SELECT lo_create(0) AS documento_id")).rejects.toThrow(/read-only|permission denied/);
      expect(await facturasCount()).toBe(1);
    });

    it("no puede leer el binario de los archivos, el texto completo ni los embeddings", async () => {
      // Las vistas de `consulta` no tienen esas columnas/tablas…
      await expect(runReadOnly("SELECT data FROM files")).rejects.toThrow(/column "data" does not exist/);
      await expect(runReadOnly("SELECT d.texto FROM documentos d")).rejects.toThrow(/column d.texto does not exist/);
      await expect(runReadOnly("SELECT embedding FROM documento_chunks")).rejects.toThrow(/does not exist/);
      // …y no se puede saltar el search_path con el esquema explícito.
      for (const sql of ["SELECT data FROM public.files", 'SELECT data FROM "public".files', "SELECT * FROM information_schema.tables"]) {
        await expect(runReadOnly(sql), sql).rejects.toThrow(/sin prefijo de esquema/);
      }
    });

    it("sí puede leer las tablas estructuradas y el nombre del archivo", async () => {
      const r = await runReadOnly(
        "SELECT d.id AS documento_id, f.name, fa.total FROM documentos d JOIN files f ON f.id = d.file_id JOIN facturas fa ON fa.documento_id = d.id",
      );
      expect(r.filas).toEqual([{ documento_id: docs.factura, name: "factura.pdf", total: "101150.00" }]);
    });

    it("corta consultas lentas (statement_timeout)", { timeout: 15_000 }, async () => {
      await expect(runReadOnly("SELECT pg_sleep(10)")).rejects.toThrow(/statement timeout/);
    });

    it("detecta que el rol de solo lectura está disponible", async () => {
      setReaderRoleForTests(undefined);
      expect(await readerRoleAvailable()).toBe(true);
    });

    describe("sin rol de solo lectura (bases administradas que no permiten CREATE ROLE)", () => {
      beforeEach(() => setReaderRoleForTests(false));
      afterEach(() => setReaderRoleForTests(undefined));

      it("las vistas siguen ocultando binarios, texto completo y embeddings", async () => {
        for (const sql of [
          "SELECT data FROM files",
          "SELECT embedding FROM documento_chunks",
          "SELECT d.texto FROM documentos d",
          "SELECT documentos.texto FROM documentos",
        ]) {
          await expect(runReadOnly(sql), sql).rejects.toThrow(/does not exist/);
        }
        await expect(runReadOnly("SELECT data FROM public.files")).rejects.toThrow(UnsafeSqlError);
      });

      it("sigue siendo de solo lectura y permite las consultas normales", async () => {
        await expect(runReadOnly("SELECT nextval('public.documentos_id_seq') AS documento_id")).rejects.toThrow(/read-only/);
        const r = await runReadOnly(
          "SELECT documento_id, total FROM facturas WHERE numero ILIKE '%data%' OR true",
        );
        expect(r.filas).toEqual([{ documento_id: docs.factura, total: "101150.00" }]);
        const clausulas = await runReadOnly("SELECT documento_id, texto FROM contrato_clausulas");
        expect(clausulas.filas).toHaveLength(1);
      });
    });

    it(`limita el resultado a ${MAX_ROWS} filas`, async () => {
      const r = await runReadOnly("SELECT g AS documento_id FROM generate_series(1, 500) g");
      expect(r.filas).toHaveLength(MAX_ROWS);
      expect(r.total).toBe(MAX_ROWS + 1); // indica que hay más
    });
  });
});

/* ================================================================== */

describe("Chat", () => {
  beforeEach(async () => {
    await resetDb();
    docs = await seed();
  });

  describe("búsqueda semántica", () => {
    it("recupera fragmentos por similitud y cita el documento de origen", async () => {
      const contratoChunk = await chunkOf(docs.contrato);
      const llm = mockChat({
        route: { modo: "semantica", pregunta: "¿Cuál es el canon del arriendo?" },
        questionVector: fakeEmbedding(contratoChunk), // la pregunta "se parece" al contrato
        answer: () => "El canon es de 2.500.000 COP mensuales [1].",
      });

      const { status, body } = await askChat({ pregunta: "¿Cuál es el canon del arriendo?" });

      expect(status).toBe(200);
      expect(body.modo).toBe("semantica");
      expect(body.sql).toBeUndefined();
      expect(body.respuesta).toBe("El canon es de 2.500.000 COP mensuales [1].");
      expect(body.fuentes[0]).toMatchObject({
        n: 1,
        documentoId: docs.contrato,
        tipo: "contrato",
        archivo: "contrato.pdf",
        citada: true,
      });
      expect(body.fuentes[0].fragmentos[0].contenido).toBe(contratoChunk);
      expect(body.fuentes[0].fragmentos[0].distancia).toBeCloseTo(0, 5);

      // El modelo recibe los fragmentos numerados por documento
      const [answerCall] = llm.callsNamed(null);
      expect(lastUserMessage(answerCall)).toContain(`[1] contrato CONTRATO DE ARRENDAMIENTO`);
      expect(lastUserMessage(answerCall)).toContain(contratoChunk);
      expect(answerCall.messages[0].content).toMatch(/Cita el documento de origen/);
      expect(llm.callsNamed("consulta_sql")).toHaveLength(0);
    });

    it("busca con la pregunta reescrita por el router (para seguir el hilo)", async () => {
      const llm = mockChat({
        route: { modo: "semantica", pregunta: "¿Quién es el arrendatario del contrato de arrendamiento?" },
      });
      await askChat({
        pregunta: "¿y quién es el arrendatario?",
        historial: [
          { role: "user", content: "¿Cuál es el canon del arriendo?" },
          { role: "assistant", content: "2.500.000 COP [1]" },
        ],
      });
      expect(llm.embedCalls.at(-1)!.input).toEqual(["¿Quién es el arrendatario del contrato de arrendamiento?"]);
      // El router recibió el historial
      const [routerCall] = llm.callsNamed("ruta");
      expect(routerCall.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    });

    it("marca como citadas solo las fuentes que aparecen en la respuesta", async () => {
      mockChat({ route: { modo: "semantica", pregunta: "¿qué compré?" }, answer: () => "Según el documento [2]." });
      const { body } = await askChat({ pregunta: "¿qué compré?" });
      expect(body.fuentes.length).toBe(3); // 3 documentos con fragmentos recuperados
      expect(body.fuentes.filter((f: { citada: boolean }) => f.citada).map((f: { n: number }) => f.n)).toEqual([2]);
    });
  });

  describe("consultas de cálculo (SQL)", () => {
    it("totales: ejecuta SQL sobre las tablas, no usa embeddings, y cita los documentos agregados", async () => {
      const llm = mockChat({
        route: { modo: "sql", pregunta: "¿Cuánto suman mis facturas por moneda?" },
        sql: [
          "SELECT moneda, SUM(total)::float8 AS total, array_agg(DISTINCT documento_id) AS documento_ids FROM facturas GROUP BY moneda",
        ],
        answer: () => "Tus facturas suman 101.150 COP [1].",
      });

      const { status, body } = await askChat({ pregunta: "¿Cuánto suman mis facturas?" });

      expect(status).toBe(200);
      expect(body.modo).toBe("sql");
      expect(body.sql).toMatchObject({
        columnas: ["moneda", "total", "documento_ids"],
        filas: [{ moneda: "COP", total: 101150, documento_ids: [docs.factura] }],
        intentos: 1,
      });
      expect(body.fuentes).toEqual([
        expect.objectContaining({ n: 1, documentoId: docs.factura, tipo: "factura", referencia: "FE-10234", citada: true }),
      ]);
      expect(llm.embedCalls).toHaveLength(0);

      // El modelo recibe el resultado con los ids sustituidos por su número de cita
      const answerPrompt = lastUserMessage(llm.callsNamed(null)[0]);
      expect(answerPrompt).toContain('"documento_ids": "[1]"');
      expect(answerPrompt).toContain("[1] factura FE-10234");
    });

    it("el prompt del generador incluye el esquema y la regla de citas", async () => {
      const llm = mockChat({
        route: { modo: "sql", pregunta: "¿cuántos documentos hay?" },
        sql: ["SELECT tipo, count(*)::int AS n, array_agg(id) AS documento_ids FROM documentos GROUP BY tipo ORDER BY tipo"],
      });
      const { body } = await askChat({ pregunta: "¿cuántos documentos hay?" });
      const system = String(llm.callsNamed("consulta_sql")[0].messages[0].content);
      expect(system).toContain("facturas(documento_id");
      expect(system).toContain("documento_ids");
      expect(body.sql.filas.map((r: { tipo: string; n: number }) => [r.tipo, r.n])).toEqual([
        ["contrato", 1],
        ["factura", 1],
        ["recibo", 1],
      ]);
      expect(body.fuentes).toHaveLength(3);
    });

    it("si la consulta falla, le devuelve el error al modelo y reintenta", async () => {
      const llm = mockChat({
        route: { modo: "sql", pregunta: "total" },
        sql: ["SELECT columna_inexistente FROM facturas", "SELECT documento_id, total FROM facturas"],
      });
      const { status, body } = await askChat({ pregunta: "total" });
      expect(status).toBe(200);
      expect(body.sql.intentos).toBe(2);
      const retry = llm.callsNamed("consulta_sql")[1];
      expect(lastUserMessage(retry)).toMatch(/column "columna_inexistente" does not exist/);
    });

    it("si el resultado no permite citar (sin documento_id), pide corregirlo", async () => {
      const llm = mockChat({
        route: { modo: "sql", pregunta: "total" },
        sql: ["SELECT SUM(total) AS total FROM facturas", "SELECT SUM(total) AS total, array_agg(documento_id) AS documento_ids FROM facturas"],
      });
      const { body } = await askChat({ pregunta: "total" });
      expect(body.sql.intentos).toBe(2);
      expect(lastUserMessage(llm.callsNamed("consulta_sql")[1])).toMatch(/documento_id/);
      expect(body.fuentes[0].documentoId).toBe(docs.factura);
    });

    it("SQL peligroso en todos los intentos → 502 y los datos quedan intactos", async () => {
      mockChat({
        route: { modo: "sql", pregunta: "borra todo" },
        sql: ["DELETE FROM facturas", "DROP TABLE facturas", "UPDATE facturas SET total = 0"],
      });
      const { status, body } = await askChat({ pregunta: "borra todo" });
      expect(status).toBe(502);
      expect(body.error).toMatch(/No pude generar una consulta válida/);
      expect(await facturasCount()).toBe(1);
      expect(Number((await pool.query("SELECT total FROM facturas")).rows[0].total)).toBe(101150);
    });

    it("el generador recibe los valores existentes para elegir filtros", async () => {
      const llm = mockChat({
        route: { modo: "sql", pregunta: "¿cuánto pagué en la cafetería?" },
        sql: ["SELECT documento_id, total FROM recibos WHERE comercio_nombre = 'CAFE AROMA'"],
      });
      await askChat({ pregunta: "¿cuánto pagué en la cafetería?" });
      const system = String(llm.callsNamed("consulta_sql")[0].messages[0].content);
      expect(system).toContain('recibos.comercio_nombre: "CAFE AROMA"');
      expect(system).toContain('facturas.emisor_nombre: "Papeleria El Sol S.A.S."');
      expect(system).toContain('contrato_partes.rol: "Arrendador", "Arrendatario"');
    });

    it("0 filas con filtro → pide revisar los filtros una vez y usa la corrección", async () => {
      const llm = mockChat({
        route: { modo: "sql", pregunta: "¿cuánto pagué en la cafetería?" },
        sql: [
          "SELECT documento_id, total FROM recibos WHERE comercio_nombre ILIKE '%cafeter%'",
          "SELECT documento_id, total FROM recibos WHERE comercio_nombre ILIKE '%cafe%'",
        ],
      });
      const { body } = await askChat({ pregunta: "¿cuánto pagué en la cafetería?" });
      expect(body.sql.intentos).toBe(2);
      expect(body.sql.filas).toEqual([{ documento_id: docs.recibo, total: "24140.00" }]);
      expect(lastUserMessage(llm.callsNamed("consulta_sql")[1])).toMatch(/0 filas/);
    });

    it("resultado vacío confirmado por el modelo → responde sin fuentes", async () => {
      const sql = "SELECT documento_id, total FROM facturas WHERE total > 1e12";
      mockChat({
        route: { modo: "sql", pregunta: "facturas de más de un billón" },
        sql: [sql, sql], // el modelo revisa y mantiene la misma consulta
        answer: () => "No hay facturas que cumplan esa condición.",
      });
      const { status, body } = await askChat({ pregunta: "facturas de más de un billón" });
      expect(status).toBe(200);
      expect(body.sql.filas).toEqual([]);
      expect(body.sql.intentos).toBe(2);
      expect(body.fuentes).toEqual([]);
    });
  });

  describe("casos generales", () => {
    it("sin documentos guardados responde sin llamar al LLM", async () => {
      await resetDb();
      const llm = mockChat({ route: { modo: "semantica", pregunta: "x" } });
      const { status, body } = await askChat({ pregunta: "¿qué tengo?" });
      expect(status).toBe(200);
      expect(body.modo).toBe("ninguno");
      expect(body.respuesta).toMatch(/Aún no hay documentos guardados/);
      expect(llm.calls).toHaveLength(0);
    });

    it("solo envía los últimos 6 mensajes del historial", async () => {
      const llm = mockChat({ route: { modo: "semantica", pregunta: "x" } });
      const historial = Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 ? ("assistant" as const) : ("user" as const),
        content: `mensaje ${i}`,
      }));
      await askChat({ pregunta: "x", historial });
      const routerMsgs = llm.callsNamed("ruta")[0].messages;
      expect(routerMsgs).toHaveLength(1 + 6 + 1);
      expect(routerMsgs[1].content).toBe("mensaje 4");
    });

    it.each([
      ["pregunta vacía", { pregunta: "   " }],
      ["sin pregunta", {}],
      ["pregunta demasiado larga", { pregunta: "x".repeat(2001) }],
      ["rol inválido en el historial", { pregunta: "hola", historial: [{ role: "system", content: "x" }] }],
    ])("petición inválida (%s) → 400", async (_label, payload) => {
      expect((await askChat(payload)).status).toBe(400);
    });

    it("error del LLM → 502", async () => {
      mockOpenRouter(() => Response.json({ error: { message: "Model overloaded" } }, { status: 503 }));
      const { status, body } = await askChat({ pregunta: "hola" });
      expect(status).toBe(502);
      expect(body.error).toBe("OpenRouter: Model overloaded");
    });
  });
});
