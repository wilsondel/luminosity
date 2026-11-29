import { describe, expect, it } from "vitest";
import {
  close,
  llmJsonSchema,
  llmOutput,
  validateDocument,
} from "@/lib/schemas";
import { contratoDatos, facturaDatos, llmOutputFor, reciboDatos } from "./helpers/fixtures";

type Obj = Record<string, unknown>;
const errs = (tipo: "factura" | "recibo" | "contrato", datos: unknown) =>
  validateDocument(tipo, datos).errores;

/** Copia con un valor reemplazado en una ruta "a.b.0.c". */
function withValue<T>(obj: T, path: string, value: unknown): T {
  const copy = structuredClone(obj) as Obj;
  const keys = path.split(".");
  let cur: Obj = copy;
  for (const k of keys.slice(0, -1)) cur = cur[k] as Obj;
  cur[keys.at(-1)!] = value;
  return copy as T;
}

/* ================================================================== */

describe("Factura", () => {
  it("una factura completa y coherente es válida", () => {
    expect(validateDocument("factura", facturaDatos())).toEqual({ valido: true, errores: {} });
  });

  it.each([
    "numero",
    "fecha_emision",
    "emisor.nombre",
    "emisor.identificacion",
    "cliente.nombre",
    "moneda",
    "subtotal",
    "total",
  ])("campo obligatorio ausente: %s → 'Campo requerido'", (path) => {
    const e = errs("factura", withValue(facturaDatos(), path, null));
    expect(e[path]).toBe("Campo requerido");
  });

  it("los campos opcionales pueden ser null", () => {
    let d = facturaDatos();
    for (const p of ["fecha_vencimiento", "cliente.identificacion", "cliente.direccion", "emisor.direccion", "descuento", "forma_pago"]) {
      d = withValue(d, p, null);
    }
    expect(validateDocument("factura", d).valido).toBe(true);
  });

  it("los opcionales también pueden faltar (análisis guardados con una versión anterior)", () => {
    const { descuento: _d, forma_pago: _f, ...antigua } = facturaDatos();
    void _d;
    void _f;
    expect(validateDocument("factura", antigua).valido).toBe(true);
  });

  it("un texto vacío o solo espacios cuenta como ausente", () => {
    expect(errs("factura", withValue(facturaDatos(), "numero", "   ")).numero).toBe("Campo requerido");
  });

  it("fecha con formato incorrecto", () => {
    expect(errs("factura", withValue(facturaDatos(), "fecha_emision", "15/11/2026")).fecha_emision).toBe(
      "Formato esperado AAAA-MM-DD",
    );
  });

  it("fecha inexistente (30 de febrero)", () => {
    expect(errs("factura", withValue(facturaDatos(), "fecha_emision", "2026-02-30")).fecha_emision).toBe(
      "Fecha inexistente",
    );
  });

  it("vencimiento anterior a la emisión", () => {
    const e = errs("factura", withValue(facturaDatos(), "fecha_vencimiento", "2026-11-01"));
    expect(e.fecha_vencimiento).toMatch(/anterior a la fecha de emisión/);
  });

  it("moneda que no es código ISO", () => {
    expect(errs("factura", withValue(facturaDatos(), "moneda", "pesos")).moneda).toMatch(/ISO/);
  });

  it("sin ítems", () => {
    const d = withValue(facturaDatos(), "items", []);
    expect(errs("factura", d).items).toBe("Debe tener al menos un ítem");
  });

  it("ítem cuyo total no es cantidad × precio", () => {
    const d = withValue(facturaDatos(), "items.0.total", 50000);
    expect(errs("factura", d)["items.0.total"]).toMatch(/No cuadra: 3 × 18\.000 = 54\.000/);
  });

  it("en factura el precio unitario de cada ítem es obligatorio", () => {
    const d = withValue(facturaDatos(), "items.0.precio_unitario", null);
    expect(errs("factura", d)["items.0.precio_unitario"]).toBe("Campo requerido");
  });

  it("cantidad 0 y precio negativo", () => {
    let d = withValue(facturaDatos(), "items.1.cantidad", 0);
    d = withValue(d, "items.1.precio_unitario", -5);
    const e = errs("factura", d);
    expect(e["items.1.cantidad"]).toBe("Debe ser mayor que 0");
    expect(e["items.1.precio_unitario"]).toBe("No puede ser negativo");
  });

  it("un número escrito como texto no numérico", () => {
    expect(errs("factura", withValue(facturaDatos(), "subtotal", "abc")).subtotal).toBe("Debe ser un número");
  });

  it("subtotal distinto de la suma de ítems", () => {
    const e = errs("factura", withValue(facturaDatos(), "subtotal", 90000));
    expect(e.subtotal).toMatch(/suma de ítems/);
  });

  it("total distinto de subtotal − descuento + impuestos", () => {
    const e = errs("factura", withValue(facturaDatos(), "total", 100000));
    expect(e.total).toMatch(/Esperado 101\.150/);
  });

  it("el descuento se tiene en cuenta en el total", () => {
    let d = withValue(facturaDatos(), "descuento", 5000);
    expect(errs("factura", d).total).toBeDefined();
    d = withValue(d, "total", 96150);
    expect(validateDocument("factura", d).valido).toBe(true);
  });

  it("tolera diferencias de redondeo pequeñas", () => {
    expect(close(190.06, 190.0635)).toBe(true);
    expect(validateDocument("factura", withValue(facturaDatos(), "total", 101150.4)).valido).toBe(true);
  });

  it("las reglas cruzadas se evalúan aunque haya otros campos inválidos", () => {
    let d = withValue(facturaDatos(), "numero", null);
    d = withValue(d, "total", 1);
    const e = errs("factura", d);
    expect(e.numero).toBe("Campo requerido");
    expect(e.total).toMatch(/Esperado/);
  });

  it("emisor completamente ausente", () => {
    expect(errs("factura", withValue(facturaDatos(), "emisor", null)).emisor).toBeDefined();
  });
});

/* ================================================================== */

describe("Recibo", () => {
  it("un recibo completo (con propina e impuestos) es válido", () => {
    expect(validateDocument("recibo", reciboDatos())).toEqual({ valido: true, errores: {} });
  });

  it("un recibo mínimo (fecha, comercio, total, moneda) es válido", () => {
    const minimo = {
      ...reciboDatos(),
      numero: null,
      hora: null,
      items: [],
      subtotal: null,
      impuestos: [],
      propina: null,
      metodo_pago: null,
    };
    expect(validateDocument("recibo", minimo).valido).toBe(true);
  });

  it.each(["fecha", "comercio.nombre", "total", "moneda"])("obligatorio ausente: %s", (path) => {
    expect(errs("recibo", withValue(reciboDatos(), path, null))[path]).toBe("Campo requerido");
  });

  it("los ítems pueden no tener precio unitario ni cantidad (tiquete POS)", () => {
    let d = withValue(reciboDatos(), "items.0.precio_unitario", null);
    d = withValue(d, "items.1.cantidad", null);
    expect(validateDocument("recibo", d).valido).toBe(true);
  });

  it("pero si los trae, el total del ítem debe cuadrar", () => {
    const d = withValue(reciboDatos(), "items.0.total", 15000);
    expect(errs("recibo", d)["items.0.total"]).toMatch(/No cuadra/);
  });

  it("hora inválida", () => {
    expect(errs("recibo", withValue(reciboDatos(), "hora", "25:00")).hora).toBe("Formato esperado HH:MM");
  });

  it("el total debe incluir la propina", () => {
    const e = errs("recibo", withValue(reciboDatos(), "total", 22140));
    expect(e.total).toMatch(/propina/);
  });
});

/* ================================================================== */

describe("Contrato", () => {
  it("un contrato completo es válido", () => {
    expect(validateDocument("contrato", contratoDatos())).toEqual({ valido: true, errores: {} });
  });

  it.each(["titulo", "fecha_firma", "objeto"])("obligatorio ausente: %s", (path) => {
    expect(errs("contrato", withValue(contratoDatos(), path, null))[path]).toBe("Campo requerido");
  });

  it("necesita al menos dos partes", () => {
    const d = withValue(contratoDatos(), "partes", [contratoDatos().partes[0]]);
    expect(errs("contrato", d).partes).toMatch(/al menos dos partes/);
  });

  it("cada parte necesita nombre y rol", () => {
    const d = withValue(contratoDatos(), "partes.1.rol", null);
    expect(errs("contrato", d)["partes.1.rol"]).toBe("Campo requerido");
  });

  it("fecha de fin anterior a la de inicio", () => {
    const d = withValue(contratoDatos(), "fecha_fin", "2026-01-01");
    expect(errs("contrato", d).fecha_fin).toMatch(/anterior a la fecha de inicio/);
  });

  it("un valor sin moneda", () => {
    const d = withValue(contratoDatos(), "moneda", null);
    expect(errs("contrato", d).moneda).toMatch(/moneda/);
  });
});

/* ================================================================== */

describe("Casos generales", () => {
  it("'otro' no tiene campos que validar", () => {
    expect(validateDocument("otro", null)).toEqual({ valido: true, errores: {} });
  });

  it("factura sin datos extraídos es inválida", () => {
    expect(validateDocument("factura", null).valido).toBe(false);
  });

  it("la salida del LLM de ejemplo cumple el esquema de extracción", () => {
    expect(llmOutput.safeParse(llmOutputFor("factura", facturaDatos())).success).toBe(true);
    expect(llmOutput.safeParse(llmOutputFor("otro")).success).toBe(true);
  });

  it("la extracción rechaza tipos desconocidos o campos faltantes", () => {
    expect(llmOutput.safeParse({ ...llmOutputFor("otro"), tipo: "pagaré" }).success).toBe(false);
    const { numero: _omit, ...sinNumero } = facturaDatos();
    void _omit;
    expect(llmOutput.safeParse(llmOutputFor("factura", sinNumero)).success).toBe(false);
  });

  it("el JSON Schema enviado al LLM es compatible con structured outputs estrictos", () => {
    const schema = llmJsonSchema();
    expect(schema).not.toHaveProperty("$schema");

    // Todo objeto debe declarar additionalProperties:false y requerir todas sus propiedades.
    const walk = (node: unknown, path: string) => {
      if (!node || typeof node !== "object") return;
      const n = node as Obj;
      if (n.type === "object") {
        expect(n.additionalProperties, path).toBe(false);
        expect([...(n.required as string[])].sort(), path).toEqual(Object.keys(n.properties as Obj).sort());
      }
      for (const [k, v] of Object.entries(n)) walk(v, `${path}.${k}`);
    };
    walk(schema, "$");
  });
});
