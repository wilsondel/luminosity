"use client";

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import type { ChatAnswer, Source } from "@/lib/chat";

type Message =
  | { id: number; role: "user"; content: string }
  | { id: number; role: "assistant"; answer: ChatAnswer }
  | { id: number; role: "error"; content: string; question: string };

const TYPE_STYLES: Record<Source["tipo"], string> = {
  factura: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  recibo: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  contrato: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
};

const SUGGESTIONS = [
  "¿Cuánto suman mis facturas por moneda?",
  "¿Cuántos documentos tengo de cada tipo?",
  "¿Quiénes son las partes del contrato y cuáles son sus obligaciones?",
  "¿Qué productos compré en la cafetería?",
];

let nextId = 1;

export default function ChatPanel({ hasDocuments, onOpen }: { hasDocuments: boolean; onOpen: (fileId: number) => void }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, pending]);

  /** Historial para el servidor: pares pregunta/respuesta (sin errores). */
  const history = () =>
    messages.flatMap((m): { role: "user" | "assistant"; content: string }[] =>
      m.role === "user"
        ? [{ role: "user", content: m.content }]
        : m.role === "assistant"
          ? [{ role: "assistant", content: m.answer.respuesta }]
          : [],
    );

  const send = async (text: string) => {
    const pregunta = text.trim();
    if (!pregunta || pending) return;
    const historial = history();
    setMessages((prev) => [...prev, { id: nextId++, role: "user", content: pregunta }]);
    setInput("");
    setPending(true);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pregunta, historial }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "No se pudo responder");
      setMessages((prev) => [...prev, { id: nextId++, role: "assistant", answer: json }]);
    } catch (e) {
      setMessages((prev) => [
        ...prev,
        { id: nextId++, role: "error", content: e instanceof Error ? e.message : "Error de red", question: pregunta },
      ]);
    } finally {
      setPending(false);
      inputRef.current?.focus();
    }
  };

  const retry = (m: Extract<Message, { role: "error" }>) => {
    // Quita la pregunta fallida y el error, y la vuelve a enviar.
    setMessages((prev) => {
      const i = prev.findIndex((x) => x.id === m.id);
      return prev.slice(0, Math.max(0, i - 1));
    });
    void send(m.question);
  };

  return (
    <section className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      {messages.length === 0 && (
        <div className="rounded-2xl border border-border bg-surface p-6 text-center">
          <p className="font-medium">Pregunta sobre tus documentos guardados</p>
          <p className="mx-auto mt-1 max-w-xl text-sm text-muted">
            Las preguntas de contenido se responden con búsqueda semántica sobre los embeddings; las de cálculos o
            totales, con una consulta SQL sobre las tablas. Cada respuesta cita su documento de origen.
          </p>
          {hasDocuments ? (
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  onClick={() => send(s)}
                  className="rounded-full border border-border px-3 py-1.5 text-xs text-muted transition-colors hover:border-accent/60 hover:text-accent"
                >
                  {s}
                </button>
              ))}
            </div>
          ) : (
            <p className="mt-4 text-sm text-amber-600 dark:text-amber-400">
              Aún no hay documentos guardados: confirma alguno en la bandeja primero.
            </p>
          )}
        </div>
      )}

      <ol className="flex flex-col gap-4" aria-live="polite">
        {messages.map((m) => (
          <li key={m.id}>
            {m.role === "user" ? (
              <div className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-md bg-accent px-4 py-2.5 text-sm whitespace-pre-wrap text-white dark:text-stone-950">
                {m.content}
              </div>
            ) : m.role === "error" ? (
              <div className="w-fit max-w-[85%] rounded-2xl rounded-bl-md border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-700 dark:text-red-300">
                {m.content}{" "}
                <button onClick={() => retry(m)} className="ml-1 underline">
                  Reintentar
                </button>
              </div>
            ) : (
              <AnswerCard answer={m.answer} onOpen={onOpen} />
            )}
          </li>
        ))}
        {pending && (
          <li className="flex items-center gap-2 text-sm text-muted">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-accent border-t-transparent" />
            Buscando en tus documentos…
          </li>
        )}
      </ol>
      <div ref={endRef} />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
        className="sticky bottom-4 flex items-end gap-2 rounded-2xl border border-border bg-surface p-2 shadow-lg"
      >
        <textarea
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(input);
            }
          }}
          rows={1}
          maxLength={2000}
          placeholder={hasDocuments ? "Pregunta algo sobre tus facturas, recibos o contratos…" : "No hay documentos guardados"}
          aria-label="Pregunta"
          className="max-h-40 min-h-10 flex-1 resize-none bg-transparent px-3 py-2 text-sm outline-none"
        />
        <button
          type="submit"
          disabled={!input.trim() || pending}
          className="rounded-xl bg-accent px-4 py-2 text-sm font-medium text-white transition hover:brightness-110 disabled:opacity-40 dark:text-stone-950"
        >
          Enviar
        </button>
      </form>
    </section>
  );
}

/* ------------------------------------------------------------------ */

function AnswerCard({ answer, onOpen }: { answer: ChatAnswer; onOpen: (fileId: number) => void }) {
  const [highlight, setHighlight] = useState<number | null>(null);
  const cited = answer.fuentes.filter((f) => f.citada);
  const others = answer.fuentes.filter((f) => !f.citada);

  const flash = (n: number) => {
    setHighlight(n);
    setTimeout(() => setHighlight(null), 1500);
  };

  return (
    <article className="max-w-[95%] rounded-2xl rounded-bl-md border border-border bg-surface">
      <header className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-muted">
        {answer.modo === "sql" ? (
          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-700 dark:text-amber-300">
            Consulta SQL
          </span>
        ) : answer.modo === "semantica" ? (
          <span className="rounded-full bg-sky-500/15 px-2 py-0.5 font-semibold text-sky-700 dark:text-sky-300">
            Búsqueda semántica
          </span>
        ) : null}
        {answer.modo !== "ninguno" && (
          <span className="truncate" title={answer.pregunta}>
            {answer.pregunta}
          </span>
        )}
      </header>

      <div className="px-4 py-3 text-sm leading-relaxed">
        <RichText text={answer.respuesta} sources={answer.fuentes} onCite={flash} />
      </div>

      {answer.sql && (
        <details className="border-t border-border px-4 py-2 text-xs">
          <summary className="cursor-pointer text-muted hover:text-foreground">
            Ver consulta SQL · {answer.sql.total > answer.sql.filas.length ? `${answer.sql.filas.length}+` : answer.sql.filas.length}{" "}
            {answer.sql.filas.length === 1 ? "fila" : "filas"}
            {answer.sql.intentos > 1 && ` · ${answer.sql.intentos} intentos`}
          </summary>
          <p className="mt-2 text-muted">{answer.sql.explicacion}</p>
          <pre className="mt-2 overflow-x-auto rounded-lg bg-background p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap">
            {answer.sql.consulta}
          </pre>
          {answer.sql.filas.length > 0 && (
            <div className="mt-2 overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-[11px]">
                <thead>
                  <tr className="border-b border-border text-left text-muted">
                    {answer.sql.columnas.map((c) => (
                      <th key={c} className="px-2 py-1.5 font-medium">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {answer.sql.filas.slice(0, 20).map((row, i) => (
                    <tr key={i} className="border-b border-border last:border-0">
                      {answer.sql!.columnas.map((c) => (
                        <td key={c} className="px-2 py-1 whitespace-nowrap tabular-nums">
                          {formatCell(row[c])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </details>
      )}

      {cited.length > 0 && (
        <footer className="flex flex-col gap-2 border-t border-border px-4 py-3">
          <p className="text-[11px] font-semibold tracking-wide text-muted uppercase">Fuentes</p>
          {cited.map((s) => (
            <SourceCard key={s.n} source={s} highlighted={highlight === s.n} onOpen={onOpen} />
          ))}
        </footer>
      )}
      {others.length > 0 && (
        <details className="border-t border-border px-4 py-2 text-xs text-muted">
          <summary className="cursor-pointer hover:text-foreground">
            {others.length} {others.length === 1 ? "documento consultado" : "documentos consultados"} sin citar
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            {others.map((s) => (
              <SourceCard key={s.n} source={s} highlighted={false} onOpen={onOpen} />
            ))}
          </div>
        </details>
      )}
    </article>
  );
}

function SourceCard({
  source: s,
  highlighted,
  onOpen,
}: {
  source: Source;
  highlighted: boolean;
  onOpen: (fileId: number) => void;
}) {
  return (
    <div
      id={`fuente-${s.documentoId}-${s.n}`}
      className={`rounded-lg border px-3 py-2 text-xs transition-colors ${
        highlighted ? "border-accent bg-accent/10" : "border-border"
      }`}
    >
      <div className="flex items-center gap-2">
        <span className="flex h-5 min-w-5 items-center justify-center rounded bg-accent/15 px-1 text-[10px] font-bold text-accent">
          {s.n}
        </span>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${TYPE_STYLES[s.tipo]}`}>
          {s.tipo}
        </span>
        <span className="truncate font-medium text-foreground">{s.referencia ?? "Sin número"}</span>
        <span className="truncate text-muted">· {s.archivo}</span>
        <button onClick={() => onOpen(s.fileId)} className="ml-auto shrink-0 text-accent hover:underline">
          Abrir
        </button>
      </div>
      {s.fragmentos && s.fragmentos.length > 0 && (
        <details className="mt-1.5">
          <summary className="cursor-pointer text-muted">
            {s.fragmentos.length} {s.fragmentos.length === 1 ? "fragmento" : "fragmentos"} · similitud{" "}
            {Math.round((1 - s.fragmentos[0].distancia) * 100)}%
          </summary>
          {s.fragmentos.map((f, i) => (
            <blockquote
              key={i}
              className="mt-1.5 max-h-40 overflow-y-auto border-l-2 border-accent/40 pl-2 whitespace-pre-wrap text-muted"
            >
              {f.contenido}
            </blockquote>
          ))}
        </details>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Texto de la respuesta: párrafos, listas, **negrita** y citas [n]    */
/* ------------------------------------------------------------------ */

function RichText({ text, sources, onCite }: { text: string; sources: Source[]; onCite: (n: number) => void }) {
  const byN = new Map(sources.map((s) => [s.n, s]));

  const inline = (line: string): ReactNode[] =>
    line.split(/(\*\*[^*]+\*\*|\[\d+\])/g).map((part, i) => {
      const cite = part.match(/^\[(\d+)\]$/);
      if (cite) {
        const n = Number(cite[1]);
        const s = byN.get(n);
        return (
          <button
            key={i}
            onClick={() => onCite(n)}
            title={s ? `${s.tipo} ${s.referencia ?? ""} · ${s.archivo}` : "Fuente desconocida"}
            className="mx-0.5 inline-flex h-4 min-w-4 -translate-y-0.5 items-center justify-center rounded bg-accent/15 px-1 align-middle text-[10px] font-bold text-accent hover:bg-accent/25"
          >
            {n}
          </button>
        );
      }
      if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
      return <Fragment key={i}>{part}</Fragment>;
    });

  const blocks: ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) {
      blocks.push(
        <ul key={blocks.length} className="my-1 list-disc pl-5">
          {list.map((l, i) => (
            <li key={i}>{inline(l)}</li>
          ))}
        </ul>,
      );
      list = [];
    }
  };
  for (const line of text.split("\n")) {
    const item = line.match(/^\s*(?:[-*•]|\d+\.)\s+(.*)$/);
    if (item) {
      list.push(item[1]);
      continue;
    }
    flush();
    if (line.trim()) blocks.push(<p key={blocks.length} className="my-1">{inline(line)}</p>);
  }
  flush();
  return <>{blocks}</>;
}

function formatCell(v: unknown): string {
  if (v == null) return "—";
  // NUMERIC llega como texto ("186150.00"): mostrarlo con separador de miles.
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) {
    return Number(v).toLocaleString("es-CO", { maximumFractionDigits: 4 });
  }
  if (typeof v === "number") return v.toLocaleString("es-CO", { maximumFractionDigits: 4 });
  if (Array.isArray(v)) return v.join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
