/**
 * Esquemas Zod de Luminosity (compartidos entre servidor y navegador).
 *
 * Hay dos capas por cada tipo de documento:
 *  1. Extracción: la forma que debe devolver el LLM. Todos los campos son
 *     anulables (`null` = "no aparece en el documento"). De aquí se genera
 *     el JSON Schema que se envía a OpenRouter (structured outputs).
 *  2. Validación: reglas de negocio (obligatorios, formatos, coherencia
 *     entre fechas y totales). Se ejecuta tras la extracción y cada vez que
 *     el usuario edita un campo.
 */
import { z } from "zod";

export const DOC_TYPES = ["factura", "recibo", "contrato", "otro"] as const;
export type DocType = (typeof DOC_TYPES)[number];
export type ValidatedType = Exclude<DocType, "otro">;

/* ================================================================== */
/* 1. Extracción (salida del LLM)                                      */
/* ================================================================== */

const s = z.string().nullable();
const n = z.number().nullable();

const parteX = z.object({ nombre: s, identificacion: s, direccion: s });
const itemX = z.object({ descripcion: s, cantidad: n, precio_unitario: n, total: n });
const impuestoX = z.object({ nombre: s, tasa: n, valor: n });

export const facturaExtraction = z.object({
  numero: s,
  fecha_emision: s,
  fecha_vencimiento: s,
  emisor: parteX,
  cliente: parteX,
  items: z.array(itemX),
  subtotal: n,
  descuento: n,
  impuestos: z.array(impuestoX),
  total: n,
  moneda: s,
  forma_pago: s,
});

export const reciboExtraction = z.object({
  numero: s,
  fecha: s,
  hora: s,
  comercio: parteX,
  items: z.array(itemX),
  subtotal: n,
  descuento: n,
  impuestos: z.array(impuestoX),
  propina: n,
  total: n,
  moneda: s,
  metodo_pago: s,
});

export const contratoExtraction = z.object({
  titulo: s,
  tipo_contrato: s,
  lugar: s,
  fecha_firma: s,
  fecha_inicio: s,
  fecha_fin: s,
  duracion: s,
  partes: z.array(z.object({ nombre: s, identificacion: s, rol: s })),
  objeto: s,
  valor: n,
  moneda: s,
  forma_pago: s,
  clausulas_clave: z.array(z.string()),
});

export const llmOutput = z.object({
  tipo: z.enum(DOC_TYPES),
  confianza: z.number().describe("Entre 0 y 1"),
  idioma: s.describe("Código ISO 639-1, ej. es, en"),
  resumen: z.string().describe("Una frase describiendo el documento"),
  texto: z.string().describe("Transcripción completa del texto visible, con saltos de línea"),
  factura: facturaExtraction.nullable(),
  recibo: reciboExtraction.nullable(),
  contrato: contratoExtraction.nullable(),
});
export type LlmOutput = z.infer<typeof llmOutput>;

/** JSON Schema para `response_format` de OpenRouter. */
export function llmJsonSchema() {
  const schema: Record<string, unknown> = z.toJSONSchema(llmOutput, { target: "draft-7" });
  delete schema.$schema;
  return schema;
}

/* ================================================================== */
/* 2. Validación (reglas de negocio)                                   */
/* ================================================================== */

const REQUIRED = "Campo requerido";

const reqStr = () =>
  z
    .string({ error: (i) => (i.input == null ? REQUIRED : "Debe ser texto") })
    .trim()
    .min(1, REQUIRED);
const optStr = () => z.string({ error: "Debe ser texto" }).nullish();

const num = (required: boolean, opts: { positive?: boolean } = {}) => {
  let base = z.number({
    error: (i) => (i.input == null || i.input === "" ? REQUIRED : "Debe ser un número"),
  });
  base = opts.positive ? base.gt(0, "Debe ser mayor que 0") : base.min(0, "No puede ser negativo");
  return required ? base : base.nullish();
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const isRealDate = (v: string) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
const dateField = (required: boolean) => {
  const base = z
    .string({ error: (i) => (i.input == null ? REQUIRED : "Debe ser texto") })
    .regex(ISO_DATE, "Formato esperado AAAA-MM-DD")
    .refine(isRealDate, "Fecha inexistente");
  return required ? base : base.nullish();
};

const currency = (required: boolean) => {
  const base = z
    .string({ error: (i) => (i.input == null ? REQUIRED : "Debe ser texto") })
    .regex(/^[A-Z]{3}$/, "Código ISO de 3 letras (COP, USD, EUR…)");
  return required ? base : base.nullish();
};

/*
 * Las reglas cruzadas usan `{ when: ALWAYS }` para ejecutarse aunque otros campos
 * del objeto sean inválidos (por defecto Zod 4 las omite). Por eso reciben datos
 * posiblemente incompletos y comprueban los tipos antes de comparar.
 */
const ALWAYS = { when: () => true };
type Loose = Record<string, unknown>;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isDate = (v: unknown): v is string => typeof v === "string" && ISO_DATE.test(v) && isRealDate(v);
const numOr0 = (v: unknown) => (isNum(v) ? v : 0);
/** Suma `k` de cada fila, o null si alguna fila no tiene un número válido. */
const sumRows = (rows: unknown, k: string): number | null => {
  if (!Array.isArray(rows)) return null;
  let acc = 0;
  for (const r of rows) {
    const v = (r as Loose | null)?.[k];
    if (!isNum(v)) return null;
    acc += v;
  }
  return acc;
};

/** Tolerancia para comparar montos (redondeos del documento). */
export function close(a: number, b: number) {
  return Math.abs(a - b) <= Math.max(0.05, Math.abs(b) * 0.005);
}
const fmt = (v: number) => (Math.round(v * 100) / 100).toLocaleString("es-CO");

const parte = (idRequired: boolean) =>
  z.object({
    nombre: reqStr(),
    identificacion: idRequired ? reqStr() : optStr(),
    direccion: optStr(),
  });

/**
 * En facturas cada ítem debe traer cantidad y precio unitario. En recibos son
 * opcionales: los tiquetes POS suelen mostrar solo "2 Capuccino 14.000".
 */
const item = (strict: boolean) => z
  .object({
    descripcion: reqStr(),
    cantidad: num(strict, { positive: true }),
    precio_unitario: num(strict),
    total: num(true),
  })
  .superRefine((raw, ctx) => {
    const it = raw as Loose;
    if (isNum(it.total) && isNum(it.cantidad) && isNum(it.precio_unitario)) {
      const expected = it.cantidad * it.precio_unitario;
      if (!close(it.total, expected)) {
        ctx.addIssue({
          code: "custom",
          path: ["total"],
          message: `No cuadra: ${fmt(it.cantidad)} × ${fmt(it.precio_unitario)} = ${fmt(expected)}`,
        });
      }
    }
  }, ALWAYS);

const impuesto = z.object({
  nombre: reqStr(),
  tasa: z
    .number({ error: "Debe ser un número" })
    .min(0, "No puede ser negativa")
    .max(100, "Debe estar entre 0 y 100")
    .nullish(),
  valor: num(true),
});


function checkSubtotal(d: Loose, ctx: z.RefinementCtx) {
  const itemsSum = sumRows(d.items, "total");
  if (isNum(d.subtotal) && itemsSum != null && Array.isArray(d.items) && d.items.length > 0) {
    if (!close(d.subtotal, itemsSum)) {
      ctx.addIssue({
        code: "custom",
        path: ["subtotal"],
        message: `No coincide con la suma de ítems (${fmt(itemsSum)})`,
      });
    }
  }
}

export const facturaSchema = z
  .object({
    numero: reqStr(),
    fecha_emision: dateField(true),
    fecha_vencimiento: dateField(false),
    emisor: parte(true),
    cliente: parte(false),
    items: z.array(item(true)).min(1, "Debe tener al menos un ítem"),
    subtotal: num(true),
    descuento: num(false),
    impuestos: z.array(impuesto),
    total: num(true, { positive: true }),
    moneda: currency(true),
    forma_pago: optStr(),
  })
  .superRefine((raw, ctx) => {
    const f = raw as Loose;
    if (isDate(f.fecha_emision) && isDate(f.fecha_vencimiento) && f.fecha_vencimiento < f.fecha_emision) {
      ctx.addIssue({
        code: "custom",
        path: ["fecha_vencimiento"],
        message: "No puede ser anterior a la fecha de emisión",
      });
    }
    checkSubtotal(f, ctx);
    const taxes = sumRows(f.impuestos, "valor");
    if (isNum(f.subtotal) && isNum(f.total) && taxes != null) {
      const expected = f.subtotal - numOr0(f.descuento) + taxes;
      if (!close(f.total, expected)) {
        ctx.addIssue({
          code: "custom",
          path: ["total"],
          message: `Esperado ${fmt(expected)} (subtotal − descuento + impuestos)`,
        });
      }
    }
  }, ALWAYS);

export const reciboSchema = z
  .object({
    numero: optStr(),
    fecha: dateField(true),
    hora: z
      .string({ error: "Debe ser texto" })
      .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, "Formato esperado HH:MM")
      .nullish(),
    comercio: parte(false),
    items: z.array(item(false)),
    subtotal: num(false),
    descuento: num(false),
    impuestos: z.array(impuesto),
    propina: num(false),
    total: num(true, { positive: true }),
    moneda: currency(true),
    metodo_pago: optStr(),
  })
  .superRefine((raw, ctx) => {
    const r = raw as Loose;
    checkSubtotal(r, ctx);
    const taxes = sumRows(r.impuestos, "valor");
    if (isNum(r.subtotal) && isNum(r.total) && taxes != null) {
      const expected = r.subtotal - numOr0(r.descuento) + taxes + numOr0(r.propina);
      if (!close(r.total, expected)) {
        ctx.addIssue({
          code: "custom",
          path: ["total"],
          message: `Esperado ${fmt(expected)} (subtotal − descuento + impuestos + propina)`,
        });
      }
    }
  }, ALWAYS);

export const contratoSchema = z
  .object({
    titulo: reqStr(),
    tipo_contrato: optStr(),
    lugar: optStr(),
    fecha_firma: dateField(true),
    fecha_inicio: dateField(false),
    fecha_fin: dateField(false),
    duracion: optStr(),
    partes: z
      .array(z.object({ nombre: reqStr(), identificacion: optStr(), rol: reqStr() }))
      .min(2, "Un contrato necesita al menos dos partes"),
    objeto: reqStr(),
    valor: num(false),
    moneda: currency(false),
    forma_pago: optStr(),
    clausulas_clave: z.array(z.string()),
  })
  .superRefine((raw, ctx) => {
    const c = raw as Loose;
    if (isDate(c.fecha_inicio) && isDate(c.fecha_fin) && c.fecha_fin < c.fecha_inicio) {
      ctx.addIssue({
        code: "custom",
        path: ["fecha_fin"],
        message: "No puede ser anterior a la fecha de inicio",
      });
    }
    if (isNum(c.valor) && !c.moneda) {
      ctx.addIssue({ code: "custom", path: ["moneda"], message: "Indica la moneda del valor" });
    }
  }, ALWAYS);

export const validationSchemas = {
  factura: facturaSchema,
  recibo: reciboSchema,
  contrato: contratoSchema,
} as const;

export const extractionSchemas = {
  factura: facturaExtraction,
  recibo: reciboExtraction,
  contrato: contratoExtraction,
} as const;

/* ================================================================== */
/* API pública de validación                                           */
/* ================================================================== */

export type Validation = {
  valido: boolean;
  /** Ruta con puntos ("items.0.total") → mensaje. */
  errores: Record<string, string>;
};

export function validateDocument(tipo: DocType, datos: unknown): Validation {
  if (tipo === "otro") return { valido: true, errores: {} };
  if (datos == null || typeof datos !== "object") {
    return { valido: false, errores: { "": "No hay datos extraídos" } };
  }

  const result = validationSchemas[tipo].safeParse(datos);
  const errores: Record<string, string> = {};

  if (!result.success) {
    for (const issue of result.error.issues) {
      const key = issue.path.join(".");
      errores[key] ??= issue.message; // el primer error de cada campo es el más básico
    }
  }
  return { valido: Object.keys(errores).length === 0, errores };
}

/** Objeto vacío con la forma de extracción de un tipo (para crear ítems/partes nuevas). */
export const EMPTY_ROWS = {
  items: { descripcion: null, cantidad: null, precio_unitario: null, total: null },
  impuestos: { nombre: null, tasa: null, valor: null },
  partes: { nombre: null, identificacion: null, rol: null },
} as const;
