/**
 * Flujo completo contra los route handlers reales y la BD de pruebas
 * (luminosity_test). OpenRouter está simulado: se comprueba lo que
 * enviamos al modelo y cómo tratamos cada tipo de respuesta.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "@/lib/db";
import {
  analyze,
  deleteFile,
  getFile,
  list,
  mockOpenRouter,
  resetDb,
  saveDatos,
  storedAnalysis,
  upload,
} from "./helpers/api";
import {
  CONTRATO,
  CORRUPT_PDF,
  FACTURA_COMPLETA,
  FACTURA_INCOMPLETA,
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

const uploadPdf = async (lines: string[][], name = "doc.pdf") =>
  upload(await makePdf(lines), name, "application/pdf");

/* ================================================================== */

describe("Subida de archivos", () => {
  it("sube un PDF válido → 201 y aparece en el listado sin analizar", async () => {
    const { status, body } = await uploadPdf([FACTURA_COMPLETA], "factura.pdf");
    expect(status).toBe(201);
    expect(body).toMatchObject({ id: 1, name: "factura.pdf", mimeType: "application/pdf", analysis: null });

    const files = await list();
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe("factura.pdf");
  });

  it("sube una imagen PNG válida → 201", async () => {
    const { status, body } = await upload(makeReceiptPng(), "recibo.png", "image/png");
    expect(status).toBe(201);
    expect(body.mimeType).toBe("image/png");
  });

  it("sin archivo en el formulario → 400", async () => {
    const { POST } = await import("@/app/api/files/route");
    const res = await POST(new Request("http://localhost/api/files", { method: "POST", body: new FormData() }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/No se envió/);
  });

  it("body que no es multipart → 400", async () => {
    const { POST } = await import("@/app/api/files/route");
    const res = await POST(
      new Request("http://localhost/api/files", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(400);
  });

  it("archivo vacío → 400", async () => {
    const { status, body } = await upload(new Uint8Array(), "vacio.pdf", "application/pdf");
    expect(status).toBe(400);
    expect(body.error).toMatch(/vacío/);
  });

  it("tipo no permitido (.txt) → 415", async () => {
    const { status } = await upload(new TextEncoder().encode("hola"), "nota.txt", "text/plain");
    expect(status).toBe(415);
  });

  it("un .txt renombrado como PDF → 422 por firma inválida", async () => {
    const { status, body } = await upload(new TextEncoder().encode("hola"), "falso.pdf", "application/pdf");
    expect(status).toBe(422);
    expect(body.error).toMatch(/no corresponde a un archivo PDF/);
  });

  it("un PDF declarado como PNG → 422", async () => {
    const { status } = await upload(await makePdf([["x"]]), "foto.png", "image/png");
    expect(status).toBe(422);
  });

  it("archivo de más de 20 MB → 413", async () => {
    const big = new Uint8Array(20 * 1024 * 1024 + 1);
    big.set(new TextEncoder().encode("%PDF-1.7"));
    const { status } = await upload(big, "enorme.pdf", "application/pdf");
    expect(status).toBe(413);
  });

  it("nada se guarda cuando la subida se rechaza", async () => {
    await upload(new TextEncoder().encode("hola"), "nota.txt", "text/plain");
    expect(await list()).toHaveLength(0);
  });
});

/* ================================================================== */

describe("Análisis con el LLM", () => {
  it("PDF de factura completo → factura válida y guardada en BD", async () => {
    const llm = mockOpenRouter(() => llmOutputFor("factura", facturaDatos()));
    const { body: file } = await uploadPdf([FACTURA_COMPLETA]);

    const { status, body } = await analyze(file.id);

    expect(status).toBe(200);
    expect(body).toMatchObject({
      tipo: "factura",
      confianza: 0.97,
      datos: { numero: "FE-10234", total: 101150 },
      validacion: { valido: true, errores: {} },
      modelo: "deepseek/deepseek-v4.1-flash",
    });
    expect(await storedAnalysis(file.id)).toEqual(body);

    // Lo que se envió a OpenRouter
    expect(llm.calls).toHaveLength(1);
    const sent = llm.calls[0];
    expect(sent.model).toBe("deepseek/deepseek-v4.1-flash");
    expect(sent.response_format?.type).toBe("json_schema");
    expect(sent.response_format?.json_schema.strict).toBe(true);
    expect(llm.imagesSent()).toBe(1);
    const img = (sent.messages[1].content as { image_url?: { url: string } }[])[1].image_url!.url;
    expect(img).toMatch(/^data:image\/png;base64,/);
  });

  it("PDF de factura incompleto → se guarda pero queda inválido con los campos faltantes marcados", async () => {
    const incompleta = { ...facturaDatos(), numero: null, total: null, emisor: { ...facturaDatos().emisor, identificacion: null } };
    mockOpenRouter(() => llmOutputFor("factura", incompleta));
    const { body: file } = await uploadPdf([FACTURA_INCOMPLETA]);

    const { status, body } = await analyze(file.id);

    expect(status).toBe(200);
    expect(body.tipo).toBe("factura");
    expect(body.validacion.valido).toBe(false);
    expect(body.validacion.errores).toEqual({
      numero: "Campo requerido",
      "emisor.identificacion": "Campo requerido",
      total: "Campo requerido",
    });
    expect((await storedAnalysis(file.id)).validacion.valido).toBe(false);
  });

  it("factura con totales que no cuadran → errores en subtotal y total", async () => {
    mockOpenRouter(() => llmOutputFor("factura", { ...facturaDatos(), subtotal: 80000, total: 99999 }));
    const { body: file } = await uploadPdf([FACTURA_COMPLETA]);
    const { body } = await analyze(file.id);
    expect(Object.keys(body.validacion.errores).sort()).toEqual(["subtotal", "total"]);
  });

  it("PDF de varias páginas → una imagen por página, máximo 5", async () => {
    const llm = mockOpenRouter(() => llmOutputFor("contrato", contratoDatos()));
    const pages = Array.from({ length: 7 }, (_, i) => [...CONTRATO, `Pagina ${i + 1}`]);
    const { body: file } = await uploadPdf(pages, "contrato-largo.pdf");

    const { status } = await analyze(file.id);

    expect(status).toBe(200);
    expect(llm.imagesSent()).toBe(5);
  });

  it("PDF escaneado (solo imagen, sin texto) → se rasteriza sin tumbar el proceso", async () => {
    // Regresión: pdf.js y la app cargaban copias nativas distintas de @napi-rs/canvas → segfault.
    const { PDFDocument } = await import("pdf-lib");
    const doc = await PDFDocument.create();
    const png = await doc.embedPng(makeReceiptPng());
    doc.addPage([420, 520]).drawImage(png, { x: 0, y: 0, width: 420, height: 520 });
    const llm = mockOpenRouter(() => llmOutputFor("recibo", reciboDatos()));
    const { body: file } = await upload(await doc.save(), "escaneo.pdf", "application/pdf");

    const { status } = await analyze(file.id);

    expect(status).toBe(200);
    expect(llm.imagesSent()).toBe(1);
  });

  it("recibo en imagen PNG → recibo válido", async () => {
    const llm = mockOpenRouter(() => llmOutputFor("recibo", reciboDatos()));
    const { body: file } = await upload(makeReceiptPng(), "recibo.png", "image/png");
    const { body } = await analyze(file.id);
    expect(body.tipo).toBe("recibo");
    expect(body.validacion.valido).toBe(true);
    expect(llm.imagesSent()).toBe(1);
  });

  it("contrato con una sola parte y fechas invertidas → inválido", async () => {
    const malo = { ...contratoDatos(), partes: [contratoDatos().partes[0]], fecha_fin: "2026-01-01" };
    mockOpenRouter(() => llmOutputFor("contrato", malo));
    const { body: file } = await uploadPdf([CONTRATO]);
    const { body } = await analyze(file.id);
    expect(body.validacion.errores).toHaveProperty("partes");
    expect(body.validacion.errores).toHaveProperty("fecha_fin");
  });

  it("documento que no es factura/recibo/contrato → tipo 'otro' sin datos", async () => {
    mockOpenRouter(() => llmOutputFor("otro"));
    const { body: file } = await uploadPdf([["Lista de compras: pan, leche, huevos"]]);
    const { body } = await analyze(file.id);
    expect(body).toMatchObject({ tipo: "otro", datos: null, validacion: { valido: true } });
  });

  it("el LLM ignora los objetos de otros tipos: solo se usa el del tipo detectado", async () => {
    mockOpenRouter(() => ({ ...llmOutputFor("recibo", reciboDatos()), factura: facturaDatos() }));
    const { body: file } = await upload(makeReceiptPng(), "r.png", "image/png");
    const { body } = await analyze(file.id);
    expect(body.datos).toEqual(reciboDatos());
  });

  it("PDF dañado → 422 y no se llama al LLM", async () => {
    const llm = mockOpenRouter(() => llmOutputFor("otro"));
    const { status: up, body: file } = await upload(CORRUPT_PDF, "roto.pdf", "application/pdf");
    expect(up).toBe(201); // la cabecera es válida, el daño se detecta al leerlo

    const { status, body } = await analyze(file.id);

    expect(status).toBe(422);
    expect(body.error).toMatch(/No se pudo leer el PDF/);
    expect(llm.calls).toHaveLength(0);
    expect(await storedAnalysis(file.id)).toBeNull();
  });

  it("OpenRouter responde con error → 502 y no se guarda análisis", async () => {
    mockOpenRouter(() => Response.json({ error: { message: "Rate limit exceeded" } }, { status: 429 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { body: file } = await uploadPdf([FACTURA_COMPLETA]);

    const { status, body } = await analyze(file.id);

    expect(status).toBe(502);
    expect(body.error).toBe("OpenRouter: Rate limit exceeded");
    expect(await storedAnalysis(file.id)).toBeNull();
  });

  it("el modelo devuelve texto que no es JSON → 502", async () => {
    mockOpenRouter(() => "Lo siento, no puedo leer este documento.");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { body: file } = await uploadPdf([FACTURA_COMPLETA]);
    const { status, body } = await analyze(file.id);
    expect(status).toBe(502);
    expect(body.error).toMatch(/JSON inválido/);
  });

  it("el modelo devuelve JSON con otra forma → 502", async () => {
    mockOpenRouter(() => ({ tipo: "factura", datos: {} }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { body: file } = await uploadPdf([FACTURA_COMPLETA]);
    const { status, body } = await analyze(file.id);
    expect(status).toBe(502);
    expect(body.error).toMatch(/no cumple el esquema/);
  });

  it("el JSON envuelto en ```json``` también se acepta", async () => {
    mockOpenRouter(() => "```json\n" + JSON.stringify(llmOutputFor("otro")) + "\n```");
    const { body: file } = await uploadPdf([["x"]]);
    expect((await analyze(file.id)).status).toBe(200);
  });

  it("analizar un archivo inexistente → 404", async () => {
    expect((await analyze(999)).status).toBe(404);
    expect((await analyze("abc")).status).toBe(404);
  });
});

/* ================================================================== */

describe("Edición de los datos extraídos", () => {
  async function analyzedInvoice(datos: object) {
    mockOpenRouter(() => llmOutputFor("factura", datos));
    const { body: file } = await uploadPdf([FACTURA_INCOMPLETA]);
    await analyze(file.id);
    return file.id as number;
  }

  it("corregir los campos inválidos deja la factura válida", async () => {
    const id = await analyzedInvoice({ ...facturaDatos(), numero: null, total: null });

    const { status, body } = await saveDatos(id, { datos: facturaDatos() });

    expect(status).toBe(200);
    expect(body.validacion).toEqual({ valido: true, errores: {} });
    expect(body.editadoEn).toBeDefined();
    expect(body.tipo).toBe("factura");
    expect(body.resumen).toBe("Documento de prueba (factura)"); // se conserva lo demás
    expect((await storedAnalysis(id)).datos.numero).toBe("FE-10234");
  });

  it("guardar datos aún inválidos los guarda e informa los errores", async () => {
    const id = await analyzedInvoice(facturaDatos());

    const { status, body } = await saveDatos(id, { datos: { ...facturaDatos(), moneda: "pesos", fecha_emision: "ayer" } });

    expect(status).toBe(200);
    expect(body.validacion.valido).toBe(false);
    expect(Object.keys(body.validacion.errores).sort()).toEqual(["fecha_emision", "moneda"]);
    expect((await storedAnalysis(id)).datos.moneda).toBe("pesos");
  });

  it("un archivo sin analizar no se puede editar → 409", async () => {
    const { body: file } = await uploadPdf([FACTURA_COMPLETA]);
    expect((await saveDatos(file.id, { datos: facturaDatos() })).status).toBe(409);
  });

  it("un documento 'otro' no se puede editar → 409", async () => {
    mockOpenRouter(() => llmOutputFor("otro"));
    const { body: file } = await uploadPdf([["x"]]);
    await analyze(file.id);
    expect((await saveDatos(file.id, { datos: {} })).status).toBe(409);
  });

  it.each([
    ["sin datos", {}],
    ["datos null", { datos: null }],
    ["datos como arreglo", { datos: [] }],
    ["datos como texto", { datos: "hola" }],
  ])("body inválido (%s) → 400", async (_label, payload) => {
    const id = await analyzedInvoice(facturaDatos());
    expect((await saveDatos(id, payload)).status).toBe(400);
  });

  it("archivo inexistente → 404", async () => {
    expect((await saveDatos(999, { datos: {} })).status).toBe(404);
  });
});

/* ================================================================== */

describe("Descarga y eliminación", () => {
  it("devuelve el archivo con su tipo MIME", async () => {
    const pdf = await makePdf([FACTURA_COMPLETA]);
    const { body: file } = await upload(pdf, "f.pdf", "application/pdf");

    const res = await getFile(file.id);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(pdf));
  });

  it("los SVG se sirven con CSP sandbox", async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const { body: file } = await upload(svg, "x.svg", "image/svg+xml");
    const res = await getFile(file.id);
    expect(res.headers.get("content-security-policy")).toMatch(/sandbox/);
  });

  it("eliminar → 204 y ya no existe", async () => {
    const { body: file } = await uploadPdf([FACTURA_COMPLETA]);
    expect((await deleteFile(file.id)).status).toBe(204);
    expect((await getFile(file.id)).status).toBe(404);
    expect(await list()).toHaveLength(0);
  });
});
