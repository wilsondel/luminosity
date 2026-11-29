import { createRequire } from "node:module";
import path from "node:path";

type CanvasModule = typeof import("@napi-rs/canvas");

/** El archivo no se pudo leer/convertir (PDF dañado, imagen corrupta…). → 422 */
export class DocumentReadError extends Error {}

const pdfjsRoot = () => path.join(process.cwd(), "node_modules", "pdfjs-dist");

let canvasModule: CanvasModule | undefined;
/**
 * La copia de @napi-rs/canvas que usa pdf.js internamente (puede estar anidada en
 * node_modules/pdfjs-dist/node_modules con otra versión). Mezclar objetos de dos
 * copias nativas distintas provoca errores de tipo o un segfault al pintar imágenes,
 * así que todo el renderizado de PDFs usa esta misma copia.
 */
export function pdfCanvas(): CanvasModule {
  canvasModule ??= createRequire(path.join(pdfjsRoot(), "package.json"))("@napi-rs/canvas") as CanvasModule;
  return canvasModule;
}

/** Abre un PDF con pdf.js en Node. Lanza DocumentReadError si está dañado. */
export async function loadPdf(data: Buffer) {
  // pdf.js dibuja con Path2D/DOMMatrix globales. El runtime de Next puede traer
  // implementaciones propias, así que forzamos las de la copia de canvas de pdf.js.
  const { Path2D, DOMMatrix, ImageData } = pdfCanvas();
  Object.assign(globalThis, { Path2D, DOMMatrix, ImageData });
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  try {
    return await getDocument({
      data: new Uint8Array(data),
      standardFontDataUrl: path.join(pdfjsRoot(), "standard_fonts") + path.sep,
      cMapUrl: path.join(pdfjsRoot(), "cmaps") + path.sep,
      cMapPacked: true,
      verbosity: 0,
    }).promise;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new DocumentReadError(`No se pudo leer el PDF (${detail}).`);
  }
}

/** Texto embebido del PDF (todas las páginas). Vacío si es un escaneo sin capa de texto. */
export async function extractPdfText(data: Buffer): Promise<string> {
  const doc = await loadPdf(data);
  const pages: string[] = [];
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items) {
        if (!("str" in item)) continue;
        text += item.str + (item.hasEOL ? "\n" : "");
      }
      pages.push(text.trim());
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  return pages.filter(Boolean).join("\n\n");
}
