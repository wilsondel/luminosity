import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

/* ------------------------------------------------------------------ */
/* Archivos de prueba                                                  */
/* ------------------------------------------------------------------ */

/** PDF con una página por cada arreglo de líneas. Incluye un rectángulo para ejercitar el dibujo vectorial. */
export async function makePdf(pages: string[][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([612, 792]);
    page.drawRectangle({ x: 40, y: 700, width: 532, height: 60, color: rgb(0.98, 0.95, 0.9) });
    lines.forEach((line, i) => page.drawText(line, { x: 50, y: 740 - i * 20, size: 11, font }));
  }
  return doc.save();
}

export const FACTURA_COMPLETA = [
  "FACTURA ELECTRONICA DE VENTA  No. FE-10234",
  "Fecha de emision: 15/11/2026   Vencimiento: 15/12/2026",
  "Emisor: Papeleria El Sol S.A.S.  NIT 900.123.456-7",
  "Direccion: Calle 45 # 12-30, Bogota",
  "Cliente: Juan Perez  CC 1.020.304.050",
  "",
  "Descripcion            Cant   V.Unit      Total",
  "Resma papel carta       3    18.000     54.000",
  "Boligrafos x12          2    15.500     31.000",
  "",
  "Subtotal: 85.000",
  "IVA 19%: 16.150",
  "TOTAL A PAGAR: COP 101.150",
];

/** Misma factura sin número, sin identificación del emisor y sin la línea de total. */
export const FACTURA_INCOMPLETA = [
  "FACTURA DE VENTA",
  "Fecha de emision: 15/11/2026",
  "Emisor: Papeleria El Sol S.A.S.",
  "Cliente: Juan Perez",
  "",
  "Descripcion            Cant   V.Unit      Total",
  "Resma papel carta       3    18.000     54.000",
  "Boligrafos x12          2    15.500     31.000",
  "",
  "Subtotal: 85.000",
];

export const CONTRATO = [
  "CONTRATO DE ARRENDAMIENTO DE VIVIENDA URBANA",
  "En Bogota, a 1 de octubre de 2026, entre:",
  "ARRENDADOR: Maria Gomez Ruiz, CC 52.111.222",
  "ARRENDATARIO: Carlos Diaz Lopez, CC 80.333.444",
  "PRIMERA - OBJETO: arrendamiento del apartamento Calle 100 # 15-20 Apto 502.",
  "SEGUNDA - CANON: $2.500.000 COP mensuales.",
  "TERCERA - DURACION: 12 meses, del 1/10/2026 al 30/09/2027.",
  "Firmas: ____________    ____________",
];

/** Tiquete POS como imagen PNG. */
export function makeReceiptPng(): Buffer {
  const c = createCanvas(420, 520);
  const x = c.getContext("2d");
  x.fillStyle = "#fff";
  x.fillRect(0, 0, 420, 520);
  x.fillStyle = "#222";
  x.font = "16px monospace";
  [
    "      CAFE AROMA",
    "   NIT 811.222.333-1",
    "Tiquete POS: 000482",
    "Fecha: 20/11/2026  Hora: 08:42",
    "--------------------------------",
    "2 Capuccino          14.000",
    "1 Croissant           6.500",
    "--------------------------------",
    "Subtotal             20.500",
    "Impoconsumo 8%        1.640",
    "Propina               2.000",
    "TOTAL               24.140",
    "Pago: Tarjeta debito",
  ].forEach((l, i) => x.fillText(l, 20, 40 + i * 30));
  return c.toBuffer("image/png");
}

/** Cabecera %PDF válida pero contenido ilegible. */
export const CORRUPT_PDF = new TextEncoder().encode("%PDF-1.7\nesto no es un pdf real \x00\x01\x02 %%EOF");

/* ------------------------------------------------------------------ */
/* Datos que devolvería el LLM                                         */
/* ------------------------------------------------------------------ */

export const facturaDatos = () => ({
  numero: "FE-10234",
  fecha_emision: "2026-11-15",
  fecha_vencimiento: "2026-12-15",
  emisor: { nombre: "Papeleria El Sol S.A.S.", identificacion: "900.123.456-7", direccion: "Calle 45 # 12-30, Bogota" },
  cliente: { nombre: "Juan Perez", identificacion: "1.020.304.050", direccion: null },
  items: [
    { descripcion: "Resma papel carta", cantidad: 3, precio_unitario: 18000, total: 54000 },
    { descripcion: "Boligrafos x12", cantidad: 2, precio_unitario: 15500, total: 31000 },
  ],
  subtotal: 85000,
  descuento: null,
  impuestos: [{ nombre: "IVA", tasa: 19, valor: 16150 }],
  total: 101150,
  moneda: "COP",
  forma_pago: null,
});

export const reciboDatos = () => ({
  numero: "000482",
  fecha: "2026-11-20",
  hora: "08:42",
  comercio: { nombre: "CAFE AROMA", identificacion: "811.222.333-1", direccion: null },
  items: [
    { descripcion: "Capuccino", cantidad: 2, precio_unitario: 7000, total: 14000 },
    { descripcion: "Croissant", cantidad: 1, precio_unitario: 6500, total: 6500 },
  ],
  subtotal: 20500,
  descuento: null,
  impuestos: [{ nombre: "Impoconsumo", tasa: 8, valor: 1640 }],
  propina: 2000,
  total: 24140,
  moneda: "COP",
  metodo_pago: "Tarjeta debito",
});

export const contratoDatos = () => ({
  titulo: "CONTRATO DE ARRENDAMIENTO DE VIVIENDA URBANA",
  tipo_contrato: "arrendamiento",
  lugar: "Bogota",
  fecha_firma: "2026-10-01",
  fecha_inicio: "2026-10-01",
  fecha_fin: "2027-09-30",
  duracion: "12 meses",
  partes: [
    { nombre: "Maria Gomez Ruiz", identificacion: "CC 52.111.222", rol: "Arrendador" },
    { nombre: "Carlos Diaz Lopez", identificacion: "CC 80.333.444", rol: "Arrendatario" },
  ],
  objeto: "Arrendamiento del apartamento Calle 100 # 15-20 Apto 502",
  valor: 2500000,
  moneda: "COP",
  forma_pago: "mensual",
  clausulas_clave: ["Canon de $2.500.000 COP mensuales"],
});

type Tipo = "factura" | "recibo" | "contrato" | "otro";

/** Salida completa del LLM (forma `llmOutput`) para un tipo y unos datos. */
export function llmOutputFor(tipo: Tipo, datos: unknown = null) {
  return {
    tipo,
    confianza: 0.97,
    idioma: "es",
    resumen: `Documento de prueba (${tipo})`,
    texto: `Transcripción OCR del documento de prueba (${tipo}). ${JSON.stringify(datos ?? {})}`,
    factura: tipo === "factura" ? datos : null,
    recibo: tipo === "recibo" ? datos : null,
    contrato: tipo === "contrato" ? datos : null,
  };
}
