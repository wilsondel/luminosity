import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

/**
 * Crea (si no existe) la base `luminosity_test` en el Postgres de Docker y
 * reinicia su esquema con db/init.sql. Nunca toca la base de desarrollo.
 */
export default async function setup() {
  const testUrl = new URL(
    process.env.TEST_DATABASE_URL ?? "postgres://luminosity:luminosity@localhost:5432/luminosity_test",
  );
  const dbName = testUrl.pathname.slice(1);
  if (!/_test$/.test(dbName)) throw new Error(`Por seguridad, la BD de tests debe terminar en _test (${dbName})`);

  const adminUrl = new URL(testUrl);
  adminUrl.pathname = "/postgres";
  const admin = new Client({ connectionString: adminUrl.toString() });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(
      `No se pudo conectar a Postgres (${(err as Error).message}). ¿Ejecutaste "docker compose up -d"?`,
    );
  }
  const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
  if (!rowCount) await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();

  const db = new Client({ connectionString: testUrl.toString() });
  await db.connect();
  // Esquema desde cero en cada ejecución (incluye la extensión vector).
  await db.query("DROP SCHEMA IF EXISTS consulta CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await db.query(fs.readFileSync(path.join(process.cwd(), "db", "init.sql"), "utf8"));
  await db.end();
}
