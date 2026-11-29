import type { ValidatedType } from "@/lib/schemas";

export type FieldKind = "text" | "number" | "date" | "time" | "textarea";

export type FieldDef = {
  /** Ruta con puntos dentro de `datos` (o dentro de la fila, en tablas). */
  key: string;
  label: string;
  kind?: FieldKind;
  wide?: boolean;
  placeholder?: string;
};

export type Section =
  | { kind: "fields"; title: string; fields: FieldDef[] }
  | { kind: "table"; title: string; key: "items" | "impuestos" | "partes"; addLabel: string; columns: FieldDef[] }
  | { kind: "list"; title: string; key: "clausulas_clave"; addLabel: string };

const parte = (prefix: string): FieldDef[] => [
  { key: `${prefix}.nombre`, label: "Nombre" },
  { key: `${prefix}.identificacion`, label: "Identificación (NIT/CC/Tax ID)" },
  { key: `${prefix}.direccion`, label: "Dirección", wide: true },
];

const itemsTable: Section = {
  kind: "table",
  title: "Ítems",
  key: "items",
  addLabel: "Agregar ítem",
  columns: [
    { key: "descripcion", label: "Descripción", wide: true },
    { key: "cantidad", label: "Cant.", kind: "number" },
    { key: "precio_unitario", label: "Precio unit.", kind: "number" },
    { key: "total", label: "Total", kind: "number" },
  ],
};

const impuestosTable: Section = {
  kind: "table",
  title: "Impuestos",
  key: "impuestos",
  addLabel: "Agregar impuesto",
  columns: [
    { key: "nombre", label: "Nombre", wide: true },
    { key: "tasa", label: "Tasa %", kind: "number" },
    { key: "valor", label: "Valor", kind: "number" },
  ],
};

const DATE = { kind: "date" as const, placeholder: "AAAA-MM-DD" };

export const SECTIONS: Record<ValidatedType, Section[]> = {
  factura: [
    {
      kind: "fields",
      title: "Documento",
      fields: [
        { key: "numero", label: "Número" },
        { key: "moneda", label: "Moneda", placeholder: "COP, USD…" },
        { key: "fecha_emision", label: "Fecha de emisión", ...DATE },
        { key: "fecha_vencimiento", label: "Fecha de vencimiento", ...DATE },
        { key: "forma_pago", label: "Forma de pago", wide: true },
      ],
    },
    { kind: "fields", title: "Emisor", fields: parte("emisor") },
    { kind: "fields", title: "Cliente", fields: parte("cliente") },
    itemsTable,
    impuestosTable,
    {
      kind: "fields",
      title: "Totales",
      fields: [
        { key: "subtotal", label: "Subtotal", kind: "number" },
        { key: "descuento", label: "Descuento", kind: "number" },
        { key: "total", label: "Total", kind: "number" },
      ],
    },
  ],
  recibo: [
    {
      kind: "fields",
      title: "Documento",
      fields: [
        { key: "numero", label: "Número" },
        { key: "moneda", label: "Moneda", placeholder: "COP, USD…" },
        { key: "fecha", label: "Fecha", ...DATE },
        { key: "hora", label: "Hora", kind: "time", placeholder: "HH:MM" },
        { key: "metodo_pago", label: "Método de pago", wide: true },
      ],
    },
    { kind: "fields", title: "Comercio", fields: parte("comercio") },
    itemsTable,
    impuestosTable,
    {
      kind: "fields",
      title: "Totales",
      fields: [
        { key: "subtotal", label: "Subtotal", kind: "number" },
        { key: "descuento", label: "Descuento", kind: "number" },
        { key: "propina", label: "Propina", kind: "number" },
        { key: "total", label: "Total", kind: "number" },
      ],
    },
  ],
  contrato: [
    {
      kind: "fields",
      title: "Contrato",
      fields: [
        { key: "titulo", label: "Título", wide: true },
        { key: "tipo_contrato", label: "Tipo de contrato" },
        { key: "lugar", label: "Lugar" },
        { key: "fecha_firma", label: "Fecha de firma", ...DATE },
        { key: "duracion", label: "Duración" },
        { key: "fecha_inicio", label: "Fecha de inicio", ...DATE },
        { key: "fecha_fin", label: "Fecha de fin", ...DATE },
      ],
    },
    {
      kind: "table",
      title: "Partes",
      key: "partes",
      addLabel: "Agregar parte",
      columns: [
        { key: "nombre", label: "Nombre", wide: true },
        { key: "identificacion", label: "Identificación" },
        { key: "rol", label: "Rol" },
      ],
    },
    {
      kind: "fields",
      title: "Condiciones",
      fields: [
        { key: "objeto", label: "Objeto", kind: "textarea", wide: true },
        { key: "valor", label: "Valor", kind: "number" },
        { key: "moneda", label: "Moneda", placeholder: "COP, USD…" },
        { key: "forma_pago", label: "Forma de pago", wide: true },
      ],
    },
    { kind: "list", title: "Cláusulas clave", key: "clausulas_clave", addLabel: "Agregar cláusula" },
  ],
};

/** Etiqueta legible de una ruta de error ("items.1.total" → "Ítems › fila 2 › Total"). */
export function labelFor(tipo: ValidatedType, path: string): string {
  if (path === "") return "Documento";
  const [head, idx, col] = path.split(".");
  for (const section of SECTIONS[tipo]) {
    if (section.kind === "fields") {
      const f = section.fields.find((f) => f.key === path);
      if (f) return `${section.title} › ${f.label}`;
      if (section.fields.some((f) => f.key.startsWith(`${head}.`)) && !idx) return section.title;
    } else if (section.key === head) {
      if (idx === undefined) return section.title;
      const c = section.kind === "table" ? section.columns.find((c) => c.key === col) : undefined;
      return `${section.title} › fila ${Number(idx) + 1}${c ? ` › ${c.label}` : ""}`;
    }
  }
  return path;
}

/** Rutas (prefijos) que pertenecen a una sección, para contar sus errores. */
export function sectionOwns(section: Section, path: string): boolean {
  if (section.kind === "fields") {
    return section.fields.some((f) => path === f.key || f.key.startsWith(`${path}.`));
  }
  return path === section.key || path.startsWith(`${section.key}.`);
}
