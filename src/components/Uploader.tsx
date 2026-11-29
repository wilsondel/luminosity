"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Analysis } from "@/lib/analyze";
import type { SavedDocument } from "@/lib/documents";
import { validateDocument, type DocType } from "@/lib/schemas";
import DocumentForm from "./DocumentForm";
import { labelFor } from "./fields";
import ChatPanel from "./ChatPanel";
import SavedDocuments from "./SavedDocuments";

type FileMeta = {
  id: number;
  name: string;
  mimeType: string;
  size: number;
  createdAt: string;
  analysis: Analysis | null;
  documento: { id: number; confirmadoEn: string } | null;
};
type Datos = Record<string, unknown>;
type ConfirmFailure = { error: string; errores?: Record<string, string> };

const ACCEPT = "image/png,image/jpeg,image/gif,image/webp,image/svg+xml,application/pdf";

const TYPE_STYLES: Record<DocType, string> = {
  factura: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  recibo: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  contrato: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  otro: "bg-stone-500/15 text-muted",
};

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Validación vigente (se recalcula por si las reglas cambiaron desde que se guardó). */
const currentValidation = (a: Analysis) => validateDocument(a.tipo, a.datos);

/** El análisis cambió (reanálisis o edición) después de confirmarlo. */
const confirmationStale = (f: FileMeta) =>
  !!f.documento &&
  !!f.analysis &&
  new Date(f.analysis.editadoEn ?? f.analysis.analizadoEn) > new Date(f.documento.confirmadoEn);

export default function Uploader() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<FileMeta[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState<Set<number>>(new Set());
  const [analysisErrors, setAnalysisErrors] = useState<Record<number, string>>({});
  const [confirming, setConfirming] = useState<Set<number>>(new Set());
  const [confirmErrors, setConfirmErrors] = useState<Record<number, ConfirmFailure>>({});
  const [view, setView] = useState<"inbox" | "saved" | "chat">("inbox");
  const [saved, setSaved] = useState<SavedDocument[]>([]);
  const [savedLoading, setSavedLoading] = useState(true);
  const [savedError, setSavedError] = useState<string | null>(null);

  const selected = files.find((f) => f.id === selectedId) ?? null;

  useEffect(() => {
    fetch("/api/files")
      .then((r) => (r.ok ? r.json() : Promise.reject(r)))
      .then((list: FileMeta[]) => {
        setFiles(list);
        setSelectedId((cur) => cur ?? list[0]?.id ?? null);
      })
      .catch(() => setError("No se pudo conectar con la base de datos."));
  }, []);

  const replaceFile = (id: number, patch: Partial<FileMeta>) =>
    setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, ...patch } : f)));

  const loadSaved = useCallback(async () => {
    setSavedLoading(true);
    try {
      const res = await fetch("/api/documents");
      if (!res.ok) throw new Error();
      setSaved(await res.json());
      setSavedError(null);
    } catch {
      setSavedError("No se pudieron cargar los documentos guardados.");
    } finally {
      setSavedLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSaved();
  }, [loadSaved]);

  // La vista se refleja en la URL (#guardados) para poder enlazarla o recargar sin perderla.
  useEffect(() => {
    const sync = () =>
      setView(window.location.hash === "#guardados" ? "saved" : window.location.hash === "#chat" ? "chat" : "inbox");
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  useEffect(() => {
    const hash = view === "saved" ? "#guardados" : view === "chat" ? "#chat" : "";
    if (window.location.hash !== hash) {
      history.replaceState(null, "", hash || window.location.pathname + window.location.search);
    }
  }, [view]);

  /** Guarda (si hay cambios) y confirma: datos → tablas, texto → pgvector. */
  const confirmFile = async (id: number, draft: Datos | null) => {
    setConfirming((s) => new Set(s).add(id));
    setConfirmErrors((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      if (draft) {
        const res = await fetch(`/api/files/${id}/analysis`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ datos: draft }),
        });
        const json = await res.json();
        if (!res.ok) throw { error: json.error ?? "No se pudieron guardar los cambios" };
        replaceFile(id, { analysis: json });
      }
      const res = await fetch(`/api/files/${id}/confirm`, { method: "POST" });
      const json = await res.json();
      if (!res.ok) throw { error: json.error ?? "No se pudo confirmar", errores: json.errores };
      const doc = json as SavedDocument;
      replaceFile(id, { documento: { id: doc.id, confirmadoEn: doc.confirmadoEn } });
      setSaved((prev) => [doc, ...prev.filter((d) => d.fileId !== id)]);
    } catch (e) {
      const failure: ConfirmFailure =
        e && typeof e === "object" && "error" in e ? (e as ConfirmFailure) : { error: "Error de red al confirmar." };
      setConfirmErrors((prev) => ({ ...prev, [id]: failure }));
    } finally {
      setConfirming((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
    }
  };

  const removeSaved = async (doc: SavedDocument) => {
    if (!confirm(`¿Quitar "${doc.referencia ?? doc.archivo}" de los documentos guardados? El archivo se conserva en la bandeja.`)) return;
    const res = await fetch(`/api/documents/${doc.id}`, { method: "DELETE" });
    if (!res.ok) {
      setSavedError("No se pudo quitar el documento.");
      return;
    }
    setSaved((prev) => prev.filter((d) => d.id !== doc.id));
    replaceFile(doc.fileId, { documento: null });
  };

  const openFromSaved = (fileId: number) => {
    setSelectedId(fileId);
    setView("inbox");
  };

  const analyze = useCallback(async (id: number) => {
    setAnalyzing((s) => new Set(s).add(id));
    setAnalysisErrors((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      const res = await fetch(`/api/files/${id}/analyze`, { method: "POST" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Error al analizar");
      setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, analysis: json } : f)));
    } catch (e) {
      setAnalysisErrors((prev) => ({
        ...prev,
        [id]: e instanceof Error ? e.message : "Error al analizar",
      }));
    } finally {
      setAnalyzing((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
    }
  }, []);

  const upload = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;
      setError(null);
      setUploading(true);
      try {
        for (const file of Array.from(fileList)) {
          const body = new FormData();
          body.append("file", file);
          const res = await fetch("/api/files", { method: "POST", body });
          const json = await res.json();
          if (!res.ok) {
            setError(`${file.name}: ${json.error ?? "error al subir"}`);
            continue;
          }
          const meta = json as FileMeta;
          setFiles((prev) => [meta, ...prev]);
          setSelectedId(meta.id);
          setView("inbox");
          void analyze(meta.id);
        }
      } catch {
        setError("Error de red al subir el archivo.");
      } finally {
        setUploading(false);
        if (inputRef.current) inputRef.current.value = "";
      }
    },
    [analyze],
  );

  // Soltar archivos en cualquier parte de la página
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const leave = () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const over = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      upload(e.dataTransfer?.files ?? null);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [upload]);

  const remove = async (file: FileMeta) => {
    const extra = file.documento ? "\nTambién se quitará de los documentos guardados." : "";
    if (!confirm(`¿Eliminar "${file.name}"?${extra}`)) return;
    const res = await fetch(`/api/files/${file.id}`, { method: "DELETE" });
    if (!res.ok) {
      setError(`No se pudo eliminar ${file.name}.`);
      return;
    }
    const next = files.filter((f) => f.id !== file.id);
    setFiles(next);
    if (selectedId === file.id) setSelectedId(next[0]?.id ?? null);
    if (file.documento) setSaved((prev) => prev.filter((d) => d.fileId !== file.id));
  };

  return (
    <div className="flex flex-col gap-5">
      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-accent/10 backdrop-blur-[2px]">
          <div className="rounded-2xl border-2 border-dashed border-accent bg-surface px-10 py-8 text-lg font-medium shadow-xl">
            Suelta para subir
          </div>
        </div>
      )}

      {/* Barra superior */}
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            <span className="text-accent">✦</span> Luminosity
          </h1>
          <p className="text-sm text-muted">
            Facturas, recibos y contratos: extracción con IA y validación de campos.
          </p>
        </div>
        <nav className="flex rounded-xl border border-border bg-surface p-1 text-sm" aria-label="Vistas">
          {(
            [
              ["inbox", "Bandeja", files.length],
              ["saved", "Guardados", saved.length],
              ["chat", "Preguntar", null],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              onClick={() => setView(key)}
              aria-current={view === key ? "page" : undefined}
              className={`rounded-lg px-3 py-1.5 transition-colors ${
                view === key ? "bg-accent/15 font-medium text-accent" : "text-muted hover:text-foreground"
              }`}
            >
              {label}
              {count !== null && <span className="ml-1.5 text-xs opacity-70">{count}</span>}
            </button>
          ))}
        </nav>
        <button
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
          className="inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-2 text-sm font-medium text-white shadow-sm transition hover:brightness-110 disabled:opacity-60 dark:text-stone-950"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 16V4m0 0-4 4m4-4 4 4M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
          </svg>
          {uploading ? "Subiendo…" : "Subir documento"}
        </button>
        <input
          ref={inputRef}
          type="file"
          accept={ACCEPT}
          multiple
          hidden
          data-testid="file-input"
          onChange={(e) => upload(e.target.files)}
        />
      </header>

      {error && (
        <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      {/* El chat se mantiene montado para conservar la conversación al cambiar de pestaña. */}
      <div className={view === "chat" ? "" : "hidden"}>
        <ChatPanel hasDocuments={saved.length > 0} onOpen={openFromSaved} />
      </div>

      {view === "chat" ? null : view === "saved" ? (
        <SavedDocuments
          docs={saved}
          loading={savedLoading}
          error={savedError}
          onOpen={openFromSaved}
          onRemove={removeSaved}
        />
      ) : (
        <>
      {/* Tira de archivos */}
      {files.length > 0 && (
        <ul className="flex gap-2 overflow-x-auto pb-1">
          {files.map((f) => (
            <li key={f.id} className="shrink-0">
              <FileChip
                file={f}
                active={f.id === selectedId}
                analyzing={analyzing.has(f.id)}
                failed={!!analysisErrors[f.id]}
                onSelect={() => setSelectedId(f.id)}
                onRemove={() => remove(f)}
              />
            </li>
          ))}
        </ul>
      )}

      {/* Documento | Datos */}
      {selected ? (
        <div className="grid items-start gap-5 lg:grid-cols-2">
          <Preview file={selected} />
          <DataPanel
            key={`${selected.id}-${selected.analysis?.analizadoEn}-${selected.analysis?.editadoEn}`}
            file={selected}
            loading={analyzing.has(selected.id)}
            error={analysisErrors[selected.id]}
            onAnalyze={() => analyze(selected.id)}
            onSaved={(analysis) => replaceFile(selected.id, { analysis })}
            confirming={confirming.has(selected.id)}
            confirmError={confirmErrors[selected.id]}
            onConfirm={(draft) => confirmFile(selected.id, draft)}
          />
        </div>
      ) : (
        <button
          onClick={() => inputRef.current?.click()}
          className="flex min-h-[55vh] flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-border bg-surface p-10 text-center transition-colors hover:border-accent/60"
        >
          <span className="text-4xl text-accent">✦</span>
          <span className="font-medium">Arrastra una factura, recibo o contrato aquí</span>
          <span className="text-sm text-muted">o haz clic para elegir · Imágenes o PDF · máx. 20 MB</span>
        </button>
      )}
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */

function FileChip({
  file,
  active,
  analyzing,
  failed,
  onSelect,
  onRemove,
}: {
  file: FileMeta;
  active: boolean;
  analyzing: boolean;
  failed: boolean;
  onSelect: () => void;
  onRemove: () => void;
}) {
  const a = file.analysis;
  const errs = a ? Object.keys(currentValidation(a).errores).length : 0;
  return (
    <div
      className={`group flex w-64 items-center gap-2.5 rounded-xl border p-2 transition-colors ${
        active ? "border-accent bg-accent/10" : "border-border bg-surface hover:border-accent/50"
      }`}
    >
      <button onClick={onSelect} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
        <Thumb file={file} />
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium">{file.name}</span>
          <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
            {analyzing ? (
              <span className="animate-pulse">Analizando…</span>
            ) : failed ? (
              <span className="text-red-500">Error</span>
            ) : a ? (
              <>
                <TypeBadge tipo={a.tipo} />
                {file.documento && !confirmationStale(file) ? (
                  <span className="text-emerald-600 dark:text-emerald-400" title="Guardado en la base de datos">
                    ● guardado
                  </span>
                ) : a.tipo !== "otro" &&
                  (errs === 0 ? (
                    <span className="text-emerald-600 dark:text-emerald-400">✓ válido</span>
                  ) : (
                    <span className="text-red-600 dark:text-red-400">
                      {errs} {errs === 1 ? "error" : "errores"}
                    </span>
                  ))}
              </>
            ) : (
              <span>{formatSize(file.size)}</span>
            )}
          </span>
        </span>
      </button>
      <button
        onClick={onRemove}
        aria-label={`Eliminar ${file.name}`}
        className="rounded-md px-1.5 py-0.5 text-muted opacity-0 transition group-hover:opacity-100 hover:bg-red-500/10 hover:text-red-500 focus-visible:opacity-100"
      >
        ×
      </button>
    </div>
  );
}

function Preview({ file }: { file: FileMeta }) {
  return (
    <section className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-surface lg:sticky lg:top-4">
      <header className="flex items-center justify-between gap-4 border-b border-border px-4 py-3">
        <p className="truncate text-sm font-medium">{file.name}</p>
        <a
          href={`/api/files/${file.id}`}
          target="_blank"
          rel="noreferrer"
          className="shrink-0 text-sm text-accent hover:underline"
        >
          Abrir ↗
        </a>
      </header>
      <div className="flex h-[78vh] items-center justify-center bg-checker p-3">
        {file.mimeType === "application/pdf" ? (
          <iframe
            key={file.id}
            src={`/api/files/${file.id}`}
            title={file.name}
            className="h-full w-full rounded-lg bg-white"
          />
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={file.id}
            src={`/api/files/${file.id}`}
            alt={file.name}
            className="max-h-full max-w-full rounded-lg object-contain shadow-sm"
          />
        )}
      </div>
    </section>
  );
}

function DataPanel({
  file,
  loading,
  error,
  onAnalyze,
  onSaved,
  confirming,
  confirmError,
  onConfirm,
}: {
  file: FileMeta;
  loading: boolean;
  error?: string;
  onAnalyze: () => void;
  onSaved: (a: Analysis) => void;
  confirming: boolean;
  confirmError?: ConfirmFailure;
  onConfirm: (draft: Datos | null) => void;
}) {
  const a = file.analysis;
  const [draft, setDraft] = useState<Datos | null>((a?.datos as Datos) ?? null);
  const [tab, setTab] = useState<"form" | "json">("form");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const validacion = useMemo(
    () => (a ? validateDocument(a.tipo, draft) : { valido: true, errores: {} }),
    [a, draft],
  );
  const dirty = !!a && JSON.stringify(draft) !== JSON.stringify(a.datos);
  const errorEntries = Object.entries(validacion.errores);
  const preview: Analysis | null = a ? { ...a, datos: draft, validacion } : null;

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(`/api/files/${file.id}/analysis`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ datos: draft }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "No se pudo guardar");
      onSaved(json);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "No se pudo guardar");
    } finally {
      setSaving(false);
    }
  };

  const reanalyze = () => {
    if (dirty && !confirm("Se perderán los cambios sin guardar. ¿Reanalizar?")) return;
    onAnalyze();
  };

  const copy = async () => {
    await navigator.clipboard.writeText(JSON.stringify(preview, null, 2));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const focusField = (path: string) => {
    setTab("form");
    requestAnimationFrame(() => {
      const el = document.getElementById(`field-${path.replace(/\./g, "-")}`);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
      el?.focus({ preventScroll: true });
    });
  };

  return (
    <section className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-surface">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <p className="text-sm font-medium">Datos extraídos</p>
          {a && !loading && <TypeBadge tipo={a.tipo} />}
          {a && !loading && (
            <span className="text-xs text-muted" title="Confianza del modelo">
              {Math.round(a.confianza * 100)}%
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {a && !loading && (
            <div className="mr-1 flex rounded-lg border border-border p-0.5 text-xs">
              {(["form", "json"] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={`rounded-md px-2 py-0.5 ${tab === t ? "bg-accent/15 text-accent" : "text-muted"}`}
                >
                  {t === "form" ? "Formulario" : "JSON"}
                </button>
              ))}
            </div>
          )}
          <button
            onClick={reanalyze}
            disabled={loading}
            className="rounded-md px-2 py-1 text-xs text-accent hover:bg-accent/10 disabled:opacity-50"
          >
            {a || error ? "Reanalizar" : "Analizar"}
          </button>
        </div>
      </header>

      {loading ? (
        <div className="flex min-h-80 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-muted">
          <span className="h-6 w-6 animate-spin rounded-full border-2 border-accent border-t-transparent" />
          Leyendo el documento con el modelo de visión…
        </div>
      ) : error ? (
        <p className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : !a ? (
        <div className="flex min-h-80 items-center justify-center p-8 text-center text-sm text-muted">
          Este archivo aún no ha sido analizado.
        </div>
      ) : (
        <>
          {a.resumen && <p className="border-b border-border px-4 py-3 text-sm">{a.resumen}</p>}

          {a.tipo !== "otro" && (
            <div
              className={`border-b px-4 py-2.5 text-sm ${
                validacion.valido
                  ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "border-red-500/20 bg-red-500/10 text-red-700 dark:text-red-300"
              }`}
              role="status"
            >
              {validacion.valido ? (
                "✓ Todos los campos son válidos"
              ) : (
                <details>
                  <summary className="cursor-pointer">
                    {errorEntries.length} {errorEntries.length === 1 ? "campo inválido" : "campos inválidos"} — revisa los campos en rojo
                  </summary>
                  <ul className="mt-2 flex flex-col gap-0.5 text-xs">
                    {errorEntries.map(([path, msg]) => (
                      <li key={path}>
                        <button onClick={() => focusField(path)} className="text-left hover:underline">
                          <b>{labelFor(a.tipo as Exclude<DocType, "otro">, path)}:</b> {msg}
                        </button>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}

          <div className="max-h-[66vh] overflow-auto p-4">
            {tab === "json" ? (
              <div className="relative">
                <button
                  onClick={copy}
                  className="absolute top-0 right-0 rounded-md px-2 py-1 text-xs text-muted hover:bg-accent/10 hover:text-accent"
                >
                  {copied ? "¡Copiado!" : "Copiar"}
                </button>
                <pre className="font-mono text-xs leading-relaxed">
                  <JsonHighlight json={JSON.stringify(preview, null, 2)} />
                </pre>
              </div>
            ) : a.tipo === "otro" || !draft ? (
              <p className="text-sm text-muted">
                El documento no se reconoció como factura, recibo ni contrato, así que no hay campos que validar.
              </p>
            ) : (
              <DocumentForm tipo={a.tipo} datos={draft} validacion={validacion} onChange={setDraft} />
            )}
          </div>

          {a.tipo !== "otro" && draft && (
            <footer className="flex flex-col gap-2 border-t border-border px-4 py-3">
              {confirmError && !confirming && (
                <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                  {confirmError.error}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-xs text-muted">
                  {saveError ? (
                    <span className="text-red-500">{saveError}</span>
                  ) : confirming ? (
                    "Guardando datos y generando embeddings…"
                  ) : dirty ? (
                    "Cambios sin guardar"
                  ) : file.documento && !confirmationStale(file) ? (
                    <span className="text-emerald-600 dark:text-emerald-400">
                      ✓ Guardado {new Date(file.documento.confirmadoEn).toLocaleString("es-CO")}
                    </span>
                  ) : file.documento ? (
                    <span className="text-amber-600 dark:text-amber-400">Hay cambios posteriores sin confirmar</span>
                  ) : a.editadoEn ? (
                    `Editado ${new Date(a.editadoEn).toLocaleString("es-CO")}`
                  ) : (
                    `Extraído por ${a.modelo}`
                  )}
                </span>
                <div className="flex gap-2">
                  <button
                    onClick={() => setDraft((a.datos as Datos) ?? null)}
                    disabled={!dirty || saving || confirming}
                    className="rounded-lg px-3 py-1.5 text-sm text-muted hover:bg-stone-500/10 disabled:opacity-40"
                  >
                    Descartar
                  </button>
                  <button
                    onClick={save}
                    disabled={!dirty || saving || confirming}
                    className="rounded-lg border border-border px-3 py-1.5 text-sm hover:border-accent/60 disabled:opacity-40"
                  >
                    {saving ? "Guardando…" : "Guardar borrador"}
                  </button>
                  <button
                    onClick={() => onConfirm(dirty ? draft : null)}
                    disabled={!validacion.valido || saving || confirming}
                    title={validacion.valido ? "Guardar en las tablas y generar embeddings" : "Corrige los campos en rojo para confirmar"}
                    className="rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-white hover:brightness-110 disabled:opacity-40 dark:text-stone-950"
                  >
                    {confirming
                      ? "Confirmando…"
                      : file.documento && !dirty && !confirmationStale(file)
                        ? "Volver a confirmar"
                        : "Confirmar y guardar"}
                  </button>
                </div>
              </div>
            </footer>
          )}
        </>
      )}
    </section>
  );
}

/** Resaltado de sintaxis mínimo para JSON ya formateado. */
function JsonHighlight({ json }: { json: string }) {
  const parts = json.split(
    /("(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
  );
  return (
    <code>
      {parts.map((p, i) => {
        if (i % 2 === 0) return p;
        const isKey = /^"/.test(p) && /^\s*:/.test(parts[i + 1] ?? "");
        const cls = isKey
          ? "text-sky-700 dark:text-sky-300"
          : p.startsWith('"')
            ? "text-emerald-700 dark:text-emerald-400"
            : p === "null"
              ? "text-muted"
              : "text-amber-700 dark:text-amber-400";
        return (
          <span key={i} className={cls}>
            {p}
          </span>
        );
      })}
    </code>
  );
}

function TypeBadge({ tipo }: { tipo: DocType }) {
  return (
    <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize ${TYPE_STYLES[tipo]}`}>
      {tipo}
    </span>
  );
}

function Thumb({ file }: { file: FileMeta }) {
  if (file.mimeType === "application/pdf") {
    return (
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-red-500/10 text-[10px] font-bold text-red-500">
        PDF
      </span>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={`/api/files/${file.id}`}
      alt=""
      loading="lazy"
      className="h-10 w-10 shrink-0 rounded-lg bg-checker object-cover"
    />
  );
}
