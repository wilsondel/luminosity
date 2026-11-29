// Aplica db/init.sql (idempotente) a la base de DATABASE_URL o la de .env.local.
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { poolConfig } from "../src/lib/db-config.mjs";

function envFromFile(file, key) {
  if (!fs.existsSync(file)) return undefined;
  const line = fs.readFileSync(file, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
  return line?.slice(key.length + 1).trim();
}

const url = process.env.DATABASE_URL ?? envFromFile(path.resolve(".env.local"), "DATABASE_URL");
if (!url) throw new Error("Falta DATABASE_URL");

const client = new pg.Client(poolConfig(url));
client.on("notice", (n) => console.warn(`[migrate] ${n.message}`));
await client.connect();
try {
  await client.query(fs.readFileSync(path.resolve("db/init.sql"), "utf8"));
} catch (err) {
  if (/extension "vector"/i.test(err.message)) {
    console.error("[migrate] La base no permite la extensión pgvector (CREATE EXTENSION vector).");
  }
  throw err;
}
const { rows } = await client.query(
  "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
);
console.log(`Esquema aplicado en ${new URL(url).pathname.slice(1)}: ${rows.map((r) => r.table_name).join(", ")}`);
await client.end();
