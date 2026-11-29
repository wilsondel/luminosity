"use client";

import { EMPTY_ROWS, type ValidatedType, type Validation } from "@/lib/schemas";
import { SECTIONS, labelFor, sectionOwns, type FieldDef, type Section } from "./fields";

type Datos = Record<string, unknown>;

/* ------------------------------------------------------------------ */
/* Utilidades de rutas ("items.0.total")                               */
/* ------------------------------------------------------------------ */

const segs = (path: string) => path.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p));

export function getAt(obj: unknown, path: string): unknown {
  return segs(path).reduce<unknown>(
    (acc, k) => (acc == null ? undefined : (acc as Record<string | number, unknown>)[k]),
    obj,
  );
}

export function setAt<T>(obj: T, path: string, value: unknown): T {
  const [head, ...rest] = segs(path);
  const container = (Array.isArray(obj) ? [...obj] : { ...(obj as object) }) as Record<
    string | number,
    unknown
  >;
  if (rest.length === 0) {
    container[head] = value;
  } else {
    const child = container[head] ?? (typeof rest[0] === "number" ? [] : {});
    container[head] = setAt(child, rest.join("."), value);
  }
  return container as T;
}

/** Texto del input → valor del modelo. Si no es un número válido se deja el texto para que Zod lo marque. */
function parseInput(kind: FieldDef["kind"], raw: string): unknown {
  const v = raw.trim();
  if (v === "") return null;
  if (kind === "number") return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : raw;
  return raw;
}

const display = (v: unknown) => (v == null ? "" : String(v));

/* ------------------------------------------------------------------ */
/* Componentes                                                         */
/* ------------------------------------------------------------------ */

const inputBase =
  "w-full rounded-lg border bg-background px-2.5 py-1.5 text-sm outline-none transition-colors focus:ring-2";
const inputOk = "border-border focus:border-accent focus:ring-accent/25";
const inputBad =
  "border-red-500 bg-red-500/5 text-red-700 focus:ring-red-500/25 dark:text-red-300";

function Input({
  id,
  field,
  value,
  error,
  onChange,
  compact,
}: {
  id: string;
  field: FieldDef;
  value: unknown;
  error?: string;
  onChange: (v: unknown) => void;
  compact?: boolean;
}) {
  const cls = `${inputBase} ${error ? inputBad : inputOk} ${
    field.kind === "number" ? "text-right tabular-nums" : ""
  }`;
  const common = {
    id,
    "aria-invalid": !!error,
    "aria-describedby": error ? `${id}-err` : undefined,
    "aria-label": compact ? field.label : undefined,
    placeholder: field.placeholder,
    className: cls,
  };
  return (
    <div className="min-w-0">
      {field.kind === "textarea" ? (
        <textarea
          {...common}
          rows={3}
          value={display(value)}
          onChange={(e) => onChange(parseInput(field.kind, e.target.value))}
        />
      ) : (
        <input
          {...common}
          type="text"
          inputMode={field.kind === "number" ? "decimal" : undefined}
          value={display(value)}
          onChange={(e) => onChange(parseInput(field.kind, e.target.value))}
        />
      )}
      {error && (
        <p id={`${id}-err`} className="mt-1 text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}

export default function DocumentForm({
  tipo,
  datos,
  validacion,
  onChange,
}: {
  tipo: ValidatedType;
  datos: Datos;
  validacion: Validation;
  onChange: (next: Datos) => void;
}) {
  const errors = validacion.errores;
  const set = (path: string, v: unknown) => onChange(setAt(datos, path, v));
  const fieldId = (path: string) => `field-${path.replace(/\./g, "-")}`;

  const errorCount = (section: Section) =>
    Object.keys(errors).filter((p) => sectionOwns(section, p)).length;

  const orphanErrors = Object.entries(errors).filter(
    ([p]) => !SECTIONS[tipo].some((s) => sectionOwns(s, p)),
  );

  return (
    <div className="flex flex-col gap-5">
      {orphanErrors.length > 0 && (
        <ul className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-400">
          {orphanErrors.map(([p, m]) => (
            <li key={p}>
              <b>{labelFor(tipo, p)}:</b> {m}
            </li>
          ))}
        </ul>
      )}

      {SECTIONS[tipo].map((section) => {
        const count = errorCount(section);
        const sectionErr =
          section.kind !== "fields" ? errors[section.key] : undefined;
        return (
          <fieldset key={section.title} className="min-w-0">
            <legend className="mb-2 flex w-full items-center gap-2 text-xs font-semibold tracking-wide text-muted uppercase">
              {section.title}
              {count > 0 && (
                <span className="rounded-full bg-red-500/15 px-1.5 py-0.5 text-[10px] text-red-600 normal-case dark:text-red-400">
                  {count} {count === 1 ? "error" : "errores"}
                </span>
              )}
            </legend>

            {section.kind === "fields" && (
              <div className="grid grid-cols-1 gap-x-3 gap-y-3 sm:grid-cols-2">
                {/* error sobre el objeto completo (p. ej. emisor = null) */}
                {section.fields
                  .filter((f) => f.key.includes("."))
                  .map((f) => f.key.split(".")[0])
                  .filter((k, i, arr) => arr.indexOf(k) === i && errors[k])
                  .map((k) => (
                    <p key={k} className="text-xs text-red-600 sm:col-span-2 dark:text-red-400">
                      {errors[k]}
                    </p>
                  ))}
                {section.fields.map((f) => (
                  <label key={f.key} className={`block ${f.wide ? "sm:col-span-2" : ""}`}>
                    <span className="mb-1 block text-xs text-muted">{f.label}</span>
                    <Input
                      id={fieldId(f.key)}
                      field={f}
                      value={getAt(datos, f.key)}
                      error={errors[f.key]}
                      onChange={(v) => set(f.key, v)}
                    />
                  </label>
                ))}
              </div>
            )}

            {section.kind === "table" && (
              <TableSection
                section={section}
                rows={(getAt(datos, section.key) as Datos[] | null) ?? []}
                errors={errors}
                fieldId={fieldId}
                onChange={(rows) => set(section.key, rows)}
              />
            )}

            {section.kind === "list" && (
              <ListSection
                section={section}
                items={(getAt(datos, section.key) as string[] | null) ?? []}
                errors={errors}
                fieldId={fieldId}
                onChange={(items) => set(section.key, items)}
              />
            )}

            {sectionErr && (
              <p className="mt-2 text-xs text-red-600 dark:text-red-400">{sectionErr}</p>
            )}
          </fieldset>
        );
      })}
    </div>
  );
}

function TableSection({
  section,
  rows,
  errors,
  fieldId,
  onChange,
}: {
  section: Extract<Section, { kind: "table" }>;
  rows: Datos[];
  errors: Record<string, string>;
  fieldId: (p: string) => string;
  onChange: (rows: Datos[]) => void;
}) {
  const template = section.columns.map((c) => (c.wide ? "minmax(0,2.2fr)" : "minmax(0,1fr)")).join(" ");
  const gridStyle = { gridTemplateColumns: `${template} 1.75rem` };

  return (
    <div className="flex flex-col gap-2">
      {rows.length > 0 && (
        <div className="grid gap-2 px-0.5 text-[11px] text-muted" style={gridStyle}>
          {section.columns.map((c) => (
            <span key={c.key} className={c.kind === "number" ? "text-right" : ""}>
              {c.label}
            </span>
          ))}
          <span />
        </div>
      )}
      {rows.map((row, i) => (
        <div key={i} className="grid items-start gap-2" style={gridStyle}>
          {section.columns.map((c) => {
            const path = `${section.key}.${i}.${c.key}`;
            return (
              <Input
                key={c.key}
                compact
                id={fieldId(path)}
                field={c}
                value={row?.[c.key]}
                error={errors[path] ?? (c === section.columns[0] ? errors[`${section.key}.${i}`] : undefined)}
                onChange={(v) => onChange(rows.map((r, j) => (j === i ? { ...r, [c.key]: v } : r)))}
              />
            );
          })}
          <button
            type="button"
            onClick={() => onChange(rows.filter((_, j) => j !== i))}
            aria-label={`Quitar fila ${i + 1}`}
            className="mt-1 rounded-md p-1 text-muted hover:bg-red-500/10 hover:text-red-500"
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => onChange([...rows, { ...EMPTY_ROWS[section.key] }])}
        className="self-start rounded-md px-2 py-1 text-xs text-accent hover:bg-accent/10"
      >
        + {section.addLabel}
      </button>
    </div>
  );
}

function ListSection({
  section,
  items,
  errors,
  fieldId,
  onChange,
}: {
  section: Extract<Section, { kind: "list" }>;
  items: string[];
  errors: Record<string, string>;
  fieldId: (p: string) => string;
  onChange: (items: string[]) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      {items.map((text, i) => {
        const path = `${section.key}.${i}`;
        return (
          <div key={i} className="flex items-start gap-2">
            <div className="flex-1">
              <Input
                compact
                id={fieldId(path)}
                field={{ key: path, label: `Cláusula ${i + 1}`, kind: "textarea" }}
                value={text}
                error={errors[path]}
                onChange={(v) => onChange(items.map((t, j) => (j === i ? ((v as string) ?? "") : t)))}
              />
            </div>
            <button
              type="button"
              onClick={() => onChange(items.filter((_, j) => j !== i))}
              aria-label={`Quitar cláusula ${i + 1}`}
              className="mt-1 rounded-md p-1 text-muted hover:bg-red-500/10 hover:text-red-500"
            >
              ×
            </button>
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => onChange([...items, ""])}
        className="self-start rounded-md px-2 py-1 text-xs text-accent hover:bg-accent/10"
      >
        + {section.addLabel}
      </button>
    </div>
  );
}
