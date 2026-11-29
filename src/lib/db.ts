import { Pool, types } from "pg";
import { poolConfig } from "@/lib/db-config.mjs";

// DATE → "AAAA-MM-DD" (por defecto pg lo convierte a Date en la zona local y puede correr un día).
types.setTypeParser(types.builtins.DATE, (v) => v);
import type { Analysis } from "@/lib/analyze";

declare global {
  var __luminosityPool: Pool | undefined;
}

// Reuse a single pool across hot reloads in development.
export const pool =
  globalThis.__luminosityPool ??
  new Pool({ ...poolConfig(), max: Number(process.env.DATABASE_POOL_MAX ?? 10) });

if (process.env.NODE_ENV !== "production") {
  globalThis.__luminosityPool = pool;
}

export type FileMeta = {
  id: number;
  name: string;
  mimeType: string;
  size: number;
  createdAt: string;
  analysis: Analysis | null;
  documento: { id: number; confirmadoEn: string } | null;
};

export const ALLOWED_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "application/pdf",
];

export const MAX_SIZE = 20 * 1024 * 1024; // 20 MB
