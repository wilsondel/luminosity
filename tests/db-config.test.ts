import { afterEach, describe, expect, it } from "vitest";
import { poolConfig } from "@/lib/db-config.mjs";

const URL_WITH_SSL = "postgres://u:p@db.example.com:11550/app?sslmode=require&application_name=x";

afterEach(() => {
  delete process.env.DATABASE_SSL;
});

describe("poolConfig (SSL de la base de datos)", () => {
  it("sin DATABASE_SSL deja la URL tal cual (Docker local)", () => {
    expect(poolConfig("postgres://u:p@localhost:5432/app")).toEqual({
      connectionString: "postgres://u:p@localhost:5432/app",
    });
  });

  it("require → SSL sin verificar certificado y quita sslmode de la URL", () => {
    process.env.DATABASE_SSL = "require";
    const cfg = poolConfig(URL_WITH_SSL);
    expect(cfg.ssl).toEqual({ rejectUnauthorized: false });
    expect(cfg.connectionString).not.toMatch(/sslmode/);
    expect(cfg.connectionString).toMatch(/application_name=x/);
  });

  it("verify → verifica el certificado", () => {
    process.env.DATABASE_SSL = "verify";
    expect(poolConfig(URL_WITH_SSL).ssl).toEqual({ rejectUnauthorized: true });
  });

  it("disable → sin SSL", () => {
    process.env.DATABASE_SSL = "disable";
    expect(poolConfig(URL_WITH_SSL).ssl).toBe(false);
  });
});
