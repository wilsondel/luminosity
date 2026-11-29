import { createCanvas, loadImage } from "@napi-rs/canvas";
import { chatCompletion, parseWith } from "@/lib/llm";
import { DocumentReadError, loadPdf, pdfCanvas } from "@/lib/pdf";
import {
  llmJsonSchema,
  llmOutput,
  validateDocument,
  type DocType,
  type Validation,
} from "@/lib/schemas";

export type { DocType } from "@/lib/schemas";
export { DocumentReadError } from "@/lib/pdf";

export const MAX_PDF_PAGES = 5;
const MAX_SIDE = 1800; // px, lado mayor de cada imagen enviada al modelo

export type Analysis = {
  tipo: DocType;
  confianza: number;
  idioma: string | null;
  resumen: string;
  /** Transcripción OCR hecha por el modelo (se usa para los embeddings si el archivo no trae texto). */
  texto: string;
  datos: Record<string, unknown> | null;
  validacion: Validation;
  modelo: string;
  analizadoEn: string;
  editadoEn?: string;
};

export { LlmError } from "@/lib/llm";

const SYSTEM_PROMPT = `Eres un sistema de OCR y extracción de datos de documentos.
Recibirás una o varias imágenes (páginas) de un único documento.
1. Lee todo el texto visible (OCR).
2. Clasifica el documento como "factura", "recibo", "contrato" u "otro".
   - factura: documento de cobro (factura, invoice, cuenta de cobro) con número, emisor/cliente identificados y montos.
   - recibo: comprobante de pago o tiquete de compra (POS, caja, constancia de pago).
   - contrato: acuerdo entre partes con cláusulas y firmas.
3. Rellena SOLO el objeto correspondiente al tipo detectado (factura, recibo o contrato) y deja los otros en null. Si es "otro", deja los tres en null.
Reglas:
- Usa exactamente los valores del documento; no inventes ni calcules datos que no aparezcan. Si un campo no aparece, usa null.
- Fechas en formato ISO YYYY-MM-DD.
- Horas en formato HH:MM (24 h).
- Montos como números sin separadores de miles (ej. "101.150" en COP → 101150; "1,234.50" en USD → 1234.5).
- "descuento" es el monto total descontado (positivo), si existe.
- Moneda en código ISO 4217 (COP, USD, EUR…) si se puede inferir.
- En "texto" transcribe TODO el texto visible del documento, en orden de lectura y con saltos de línea, sin resumir.
- Responde únicamente con JSON válido.`;

/* ------------------------------------------------------------------ */
/* Conversión del archivo a imágenes                                   */
/* ------------------------------------------------------------------ */

async function imageToPng(data: Buffer): Promise<string> {
  let img;
  try {
    img = await loadImage(data);
  } catch {
    throw new DocumentReadError("No se pudo leer la imagen (archivo dañado o formato no soportado).");
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff"; // fondo blanco para PNG/SVG transparentes
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return `data:image/png;base64,${(await canvas.encode("png")).toString("base64")}`;
}

export async function pdfToPngs(data: Buffer): Promise<string[]> {
  const doc = await loadPdf(data);
  const { createCanvas } = pdfCanvas(); // misma copia nativa que usa pdf.js

  const pages: string[] = [];
  try {
    for (let i = 1; i <= Math.min(doc.numPages, MAX_PDF_PAGES); i++) {
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({
        scale: MAX_SIDE / Math.max(base.width, base.height),
      });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({
        canvas: canvas as unknown as HTMLCanvasElement,
        canvasContext: ctx as unknown as CanvasRenderingContext2D,
        viewport,
      }).promise;
      pages.push(`data:image/png;base64,${(await canvas.encode("png")).toString("base64")}`);
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  if (pages.length === 0) throw new DocumentReadError("El PDF no tiene páginas.");
  return pages;
}

export async function documentToImages(data: Buffer, mimeType: string) {
  return mimeType === "application/pdf" ? pdfToPngs(data) : [await imageToPng(data)];
}

/* ------------------------------------------------------------------ */
/* Llamada a OpenRouter                                                */
/* ------------------------------------------------------------------ */

export async function analyzeDocument(data: Buffer, mimeType: string): Promise<Analysis> {
  const images = await documentToImages(data, mimeType);

  const { content, model } = await chatCompletion({
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: `Analiza este documento (${images.length} página(s)) y devuelve el JSON.` },
          ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
        ],
      },
    ],
    jsonSchema: { name: "documento", schema: llmJsonSchema() },
  });

  const out = parseWith(llmOutput, content);
  const datos = out.tipo === "otro" ? null : (out[out.tipo] as Record<string, unknown> | null);

  return {
    tipo: out.tipo,
    confianza: out.confianza,
    idioma: out.idioma,
    resumen: out.resumen,
    texto: out.texto,
    datos,
    validacion: validateDocument(out.tipo, datos),
    modelo: model,
    analizadoEn: new Date().toISOString(),
  };
}
