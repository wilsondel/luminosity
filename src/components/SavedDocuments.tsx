"use client";

import type { SavedDocument } from "@/lib/documents";
import type { DocType } from "@/lib/schemas";

const TYPE_STYLES: Record<DocType, string> = {
  factura: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  recibo: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  contrato: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  otro: "bg-stone-500/15 text-muted",
};

function money(v: number | null, currency: string | null) {
  if (v == null) return "—";
  try {
    return new Intl.NumberFormat("es-CO", {
      style: "currency",
      currency: currency ?? "COP",
      maximumFractionDigits: 2,
    }).format(v);
  } catch {
    return `${v.toLocaleString("es-CO")} ${currency ?? ""}`.trim();
  }
}

const date = (v: string | null) =>
  v ? new Date(`${v}T00:00:00`).toLocaleDateString("es-CO", { dateStyle: "medium" }) : "—";

export default function SavedDocuments({
  docs,
  loading,
  error,
  onOpen,
  onRemove,
}: {
  docs: SavedDocument[];
  loading: boolean;
  error: string | null;
  onOpen: (fileId: number) => void;
  onRemove: (doc: SavedDocument) => void;
}) {
  if (error) {
    return (
      <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-400">
        {error}
      </p>
    );
  }
  if (!loading && docs.length === 0) {
    return (
      <div className="flex min-h-[40vh] flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-surface p-10 text-center">
        <p className="font-medium">Aún no hay documentos guardados</p>
        <p className="max-w-md text-sm text-muted">
          Analiza un documento en la bandeja, corrige los campos en rojo y pulsa{" "}
          <b>Confirmar y guardar</b>: sus datos pasan a las tablas de PostgreSQL y su texto a pgvector.
        </p>
      </div>
    );
  }

  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-surface">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[860px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted">
              <th className="px-4 py-3 font-medium">Documento</th>
              <th className="px-4 py-3 font-medium">Fecha</th>
              <th className="px-4 py-3 font-medium">Emisor / comercio / partes</th>
              <th className="px-4 py-3 text-right font-medium">Monto</th>
              <th className="px-4 py-3 font-medium">Texto (pgvector)</th>
              <th className="px-4 py-3 font-medium">Confirmado</th>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody>
            {loading && docs.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-muted">
                  Cargando…
                </td>
              </tr>
            ) : (
              docs.map((d) => (
                <tr key={d.id} className="group border-b border-border last:border-0 hover:bg-accent/5">
                  <td className="max-w-72 px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize ${TYPE_STYLES[d.tipo]}`}
                      >
                        {d.tipo}
                      </span>
                      <span className="truncate font-medium" title={d.referencia ?? undefined}>
                        {d.referencia ?? "Sin número"}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted" title={d.resumen ?? undefined}>
                      {d.archivo}
                    </p>
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">{date(d.fecha)}</td>
                  <td className="max-w-64 truncate px-4 py-3" title={d.contraparte ?? undefined}>
                    {d.contraparte ?? "—"}
                  </td>
                  <td className="px-4 py-3 text-right whitespace-nowrap tabular-nums">
                    {money(d.monto, d.moneda)}
                  </td>
                  <td className="px-4 py-3 text-xs whitespace-nowrap text-muted">
                    {d.fragmentos} {d.fragmentos === 1 ? "fragmento" : "fragmentos"} ·{" "}
                    {d.caracteres.toLocaleString("es-CO")} car.
                    <span
                      className="ml-1.5 rounded bg-stone-500/10 px-1 py-0.5 text-[10px] uppercase"
                      title={d.textoFuente === "pdf" ? "Texto embebido del PDF" : "Transcripción OCR del modelo"}
                    >
                      {d.textoFuente}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs whitespace-nowrap text-muted">
                    {new Date(d.confirmadoEn).toLocaleString("es-CO", { dateStyle: "short", timeStyle: "short" })}
                  </td>
                  <td className="px-4 py-3 text-right whitespace-nowrap">
                    <button
                      onClick={() => onOpen(d.fileId)}
                      className="rounded-md px-2 py-1 text-xs text-accent hover:bg-accent/10"
                    >
                      Abrir
                    </button>
                    <button
                      onClick={() => onRemove(d)}
                      className="rounded-md px-2 py-1 text-xs text-muted hover:bg-red-500/10 hover:text-red-500"
                    >
                      Quitar
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
