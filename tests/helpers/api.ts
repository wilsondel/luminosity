import { vi } from "vitest";
import * as filesRoute from "@/app/api/files/route";
import * as fileRoute from "@/app/api/files/[id]/route";
import * as analyzeRoute from "@/app/api/files/[id]/analyze/route";
import * as analysisRoute from "@/app/api/files/[id]/analysis/route";
import * as confirmRoute from "@/app/api/files/[id]/confirm/route";
import * as documentsRoute from "@/app/api/documents/route";
import * as documentRoute from "@/app/api/documents/[id]/route";
import * as chatRoute from "@/app/api/chat/route";
import { EMBEDDING_DIMENSIONS } from "@/lib/embeddings";
import { pool } from "@/lib/db";
import type { NextRequest } from "next/server";

/* Llamadas directas a los route handlers (sin levantar el servidor). */

const ctx = (id: number | string) => ({ params: Promise.resolve({ id: String(id) }) });
const req = (url: string, init?: RequestInit) =>
  new Request(`http://localhost${url}`, init) as unknown as NextRequest;

export async function upload(bytes: Uint8Array | Buffer, name: string, type: string) {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(bytes)], name, { type }));
  const res = await filesRoute.POST(req("/api/files", { method: "POST", body: form }));
  return { status: res.status, body: await res.json() };
}

export async function list() {
  const res = await filesRoute.GET();
  return res.json();
}

export async function getFile(id: number | string) {
  return fileRoute.GET(req(`/api/files/${id}`), ctx(id));
}

export async function deleteFile(id: number | string) {
  return fileRoute.DELETE(req(`/api/files/${id}`, { method: "DELETE" }), ctx(id));
}

export async function analyze(id: number | string) {
  const res = await analyzeRoute.POST(req(`/api/files/${id}/analyze`, { method: "POST" }), ctx(id));
  return { status: res.status, body: await res.json() };
}

export async function saveDatos(id: number | string, payload: unknown) {
  const res = await analysisRoute.PUT(
    req(`/api/files/${id}/analysis`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
    ctx(id),
  );
  return { status: res.status, body: await res.json() };
}

export async function confirm(id: number | string) {
  const res = await confirmRoute.POST(req(`/api/files/${id}/confirm`, { method: "POST" }), ctx(id));
  return { status: res.status, body: await res.json() };
}

export async function listSaved() {
  const res = await documentsRoute.GET();
  return res.json();
}

export async function removeSaved(id: number | string) {
  return documentRoute.DELETE(req(`/api/documents/${id}`, { method: "DELETE" }), ctx(id));
}

export async function askChat(payload: unknown) {
  const res = await chatRoute.POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
  return { status: res.status, body: await res.json() };
}

export async function storedAnalysis(id: number) {
  const { rows } = await pool.query("SELECT analysis FROM files WHERE id = $1", [id]);
  return rows[0]?.analysis ?? null;
}

export async function resetDb() {
  await pool.query("TRUNCATE files, documentos RESTART IDENTITY CASCADE");
}

/* ------------------------------------------------------------------ */
/* Simulación de OpenRouter                                            */
/* ------------------------------------------------------------------ */

export type OpenRouterBody = {
  model: string;
  temperature?: number;
  response_format?: { type: string; json_schema: { name: string; strict: boolean; schema: unknown } };
  messages: { role: string; content: string | { type: string; image_url?: { url: string } }[] }[];
};

/** Vector determinista (normalizado) a partir de un texto, para simular embeddings. */
export function fakeEmbedding(text: string, dims = EMBEDDING_DIMENSIONS): number[] {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const v = Array.from({ length: dims }, (_, i) => Math.sin(h + i * 12.9898));
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}

type EmbeddingsBody = { model: string; input: string[]; dimensions: number };

/**
 * Intercepta `fetch` hacia OpenRouter. `reply` recibe el body enviado y
 * devuelve la salida del modelo (objeto → se serializa como content) o una Response.
 * `embed` simula /embeddings (por defecto, vectores deterministas de 1536 dimensiones).
 */
export function mockOpenRouter(
  reply: (body: OpenRouterBody) => unknown,
  embed: (body: EmbeddingsBody) => Response | number[][] = (b) => b.input.map((t) => fakeEmbedding(t)),
) {
  const calls: OpenRouterBody[] = [];
  const embedCalls: EmbeddingsBody[] = [];
  const realFetch = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://openrouter.ai/")) return realFetch(input, init);
    if (url.endsWith("/embeddings")) {
      const eb = JSON.parse(String(init?.body)) as EmbeddingsBody;
      embedCalls.push(eb);
      const out = embed(eb);
      if (out instanceof Response) return out;
      return Response.json({
        model: eb.model,
        data: out.map((embedding, index) => ({ object: "embedding", index, embedding })),
      });
    }
    const body = JSON.parse(String(init?.body)) as OpenRouterBody;
    calls.push(body);
    const out = reply(body);
    if (out instanceof Response) return out;
    return Response.json({
      model: body.model,
      choices: [{ message: { role: "assistant", content: typeof out === "string" ? out : JSON.stringify(out) } }],
    });
  });
  return {
    calls,
    embedCalls,
    spy,
    imagesSent: (i = 0) =>
      (calls[i].messages[1].content as { type: string }[]).filter((p) => p.type === "image_url").length,
    /** Llamadas cuyo response_format tiene ese nombre (o sin response_format si name = null). */
    callsNamed: (name: string | null) =>
      calls.filter((c) => (c.response_format?.json_schema.name ?? null) === name),
  };
}
