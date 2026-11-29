// Configuración de conexión compartida por la app (src/lib/db.ts) y scripts/migrate.mjs.
//
// DATABASE_SSL:
//   (sin definir) → lo que diga la URL (local con Docker: sin SSL)
//   "disable"     → sin SSL
//   "require"     → SSL cifrado sin verificar el certificado (típico en bases administradas)
//   "verify"      → SSL verificando el certificado
export function poolConfig(url = process.env.DATABASE_URL) {
  const mode = process.env.DATABASE_SSL?.trim().toLowerCase();
  if (!url || !mode) return { connectionString: url };
  // pg da prioridad al sslmode de la URL sobre la opción `ssl`, así que se quita.
  const u = new URL(url);
  for (const k of ["sslmode", "ssl", "sslrootcert", "sslcert", "sslkey", "uselibpqcompat"]) u.searchParams.delete(k);
  const ssl = mode === "disable" ? false : { rejectUnauthorized: mode === "verify" };
  return { connectionString: u.toString(), ssl };
}
