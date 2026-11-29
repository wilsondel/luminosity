/**
 * Pruebas de extremo a extremo con el modelo REAL de OpenRouter.
 * Cuestan dinero (céntimos) y dependen de la red, por eso solo corren con:
 *
 *   npm run test:llm
 *
 * Verifican que el modelo + prompt + esquemas clasifican y extraen bien
 * documentos conocidos, incluido un PDF incompleto.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "@/lib/db";
import { embedTexts, toVector } from "@/lib/embeddings";
import { analyze, askChat, confirm, resetDb, upload } from "./helpers/api";
import { CONTRATO, FACTURA_COMPLETA, FACTURA_INCOMPLETA, makePdf, makeReceiptPng } from "./helpers/fixtures";

const enabled = process.env.RUN_LLM_TESTS === "1";

describe.skipIf(!enabled)("LLM real (OpenRouter)", { timeout: 150_000 }, () => {
  beforeAll(async () => {
    if (!process.env.OPENROUTER_API_KEY) throw new Error("Falta OPENROUTER_API_KEY en .env.local");
    await resetDb();
  });
  afterAll(() => pool.end());

  const ids: Record<string, number> = {};

  async function run(bytes: Uint8Array | Buffer, name: string, type: string) {
    const { body: file } = await upload(bytes, name, type);
    ids[name] = file.id;
    const res = await analyze(file.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.texto.length).toBeGreaterThan(20); // transcripción OCR
    return res.body;
  }

  it("PDF de factura completo → factura válida con sus datos", async () => {
    const a = await run(await makePdf([FACTURA_COMPLETA]), "factura.pdf", "application/pdf");
    expect(a.tipo).toBe("factura");
    expect(a.datos).toMatchObject({ numero: "FE-10234", total: 101150, subtotal: 85000, moneda: "COP" });
    expect(a.validacion.errores).toEqual({});
  });

  it("PDF de factura incompleto → factura inválida: falta número, NIT del emisor y total", async () => {
    const a = await run(await makePdf([FACTURA_INCOMPLETA]), "incompleta.pdf", "application/pdf");
    expect(a.tipo).toBe("factura");
    expect(a.validacion.valido).toBe(false);
    expect(a.validacion.errores).toMatchObject({
      numero: "Campo requerido",
      "emisor.identificacion": "Campo requerido",
      total: "Campo requerido",
    });
  });

  it("recibo POS en PNG → recibo válido", async () => {
    const a = await run(makeReceiptPng(), "recibo.png", "image/png");
    expect(a.tipo).toBe("recibo");
    expect(a.datos).toMatchObject({ total: 24140, propina: 2000, moneda: "COP" });
    expect(a.validacion.errores).toEqual({});
  });

  it("contrato en PDF → contrato con dos partes", async () => {
    const a = await run(await makePdf([CONTRATO]), "contrato.pdf", "application/pdf");
    expect(a.tipo).toBe("contrato");
    expect(a.datos.partes).toHaveLength(2);
    expect(a.datos).toMatchObject({ fecha_inicio: "2026-10-01", fecha_fin: "2027-09-30", valor: 2500000 });
  });

  it("factura en inglés de panadería (samples/) → factura válida con descuento", async () => {
    const pdf = fs.readFileSync(path.join(process.cwd(), "samples", "golden-crumb-bakery-invoice.pdf"));
    const a = await run(pdf, "bakery.pdf", "application/pdf");
    expect(a.tipo).toBe("factura");
    expect(a.idioma).toBe("en");
    expect(a.datos).toMatchObject({ numero: "GCB-2026-0417", total: 2493.86, descuento: 116.2, moneda: "USD" });
    expect(a.validacion.errores).toEqual({});
  });

  it("confirmar guarda en tablas + embeddings reales, y la búsqueda semántica encuentra el documento", async () => {
    for (const name of ["factura.pdf", "recibo.png", "contrato.pdf"]) {
      const res = await confirm(ids[name]);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.fragmentos).toBeGreaterThan(0);
    }
    expect((await confirm(ids["incompleta.pdf"])).status).toBe(422);

    const search = async (query: string) => {
      const [v] = await embedTexts([query]);
      const { rows } = await pool.query(
        `SELECT d.tipo FROM documento_chunks k JOIN documentos d ON d.id = k.documento_id
          ORDER BY k.embedding <=> $1::vector LIMIT 1`,
        [toVector(v)],
      );
      return rows[0].tipo;
    };
    expect(await search("resmas de papel y bolígrafos")).toBe("factura");
    expect(await search("canon mensual del arriendo del apartamento")).toBe("contrato");
    expect(await search("capuccino y croissant en la cafetería")).toBe("recibo");
  });

  describe("chat (depende de los documentos confirmados arriba)", () => {
    type Src = { tipo: string; citada: boolean };
    const citedTypes = (body: { fuentes: Src[] }) => body.fuentes.filter((f) => f.citada).map((f) => f.tipo);

    async function chat(pregunta: string, historial: { role: string; content: string }[] = []) {
      const res = await askChat({ pregunta, historial });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.respuesta, "toda respuesta debe citar").toMatch(/\[\d+\]/);
      return res.body;
    }

    it("contenido → búsqueda semántica y cita el contrato", async () => {
      const a = await chat("¿Cuál es el canon mensual del arriendo del apartamento?");
      expect(a.modo).toBe("semantica");
      expect(a.respuesta).toMatch(/2[.,]?500[.,]?000/);
      expect(citedTypes(a)).toContain("contrato");
    });

    it("seguimiento con historial → entiende a qué se refiere", async () => {
      const primera = await chat("¿Cuál es el canon mensual del arriendo del apartamento?");
      const a = await chat("¿Y quién es el arrendatario?", [
        { role: "user", content: "¿Cuál es el canon mensual del arriendo del apartamento?" },
        { role: "assistant", content: primera.respuesta },
      ]);
      expect(a.respuesta).toMatch(/Carlos/);
      expect(citedTypes(a)).toContain("contrato");
    });

    it("totales → SQL, con el monto exacto y la factura citada", async () => {
      const a = await chat("¿Cuánto suman los totales de mis facturas, por moneda?");
      expect(a.modo).toBe("sql");
      const cop = a.sql.filas.find((r: Record<string, unknown>) => Object.values(r).includes("COP"));
      expect(cop, JSON.stringify(a.sql)).toBeDefined();
      expect(Object.values(cop).map(Number)).toContain(101150);
      expect(a.respuesta).toMatch(/101[.,]?150/);
      expect(citedTypes(a)).toEqual(["factura"]);
    });

    it("conteo → SQL", async () => {
      const a = await chat("¿Cuántos documentos tengo guardados de cada tipo?");
      expect(a.modo).toBe("sql");
      expect(a.fuentes.length).toBe(3);
    });

    it("gasto con propina → SQL sobre recibos", async () => {
      const a = await chat("¿Cuánto pagué en total en la cafetería, incluida la propina?");
      expect(a.modo).toBe("sql");
      expect(a.respuesta).toMatch(/24[.,]?140/);
      expect(citedTypes(a)).toContain("recibo");
    });
  });
});
