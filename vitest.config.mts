import path from "node:path";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

const env = loadEnv("test", process.cwd(), "");
const fromLocal = loadEnv("development", process.cwd(), "");
const runLlm = process.env.RUN_LLM_TESTS === "1";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    setupFiles: ["tests/setup.ts"],
    // Todos los archivos comparten la base de datos de pruebas.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      DATABASE_URL:
        env.TEST_DATABASE_URL ?? "postgres://luminosity:luminosity@localhost:5432/luminosity_test",
      // Sin RUN_LLM_TESTS=1 nunca se usa la API key real: OpenRouter está simulado.
      OPENROUTER_API_KEY: runLlm ? (fromLocal.OPENROUTER_API_KEY ?? "") : "test-key",
      OPENROUTER_MODEL: fromLocal.OPENROUTER_MODEL ?? "deepseek/deepseek-v4.1-flash",
    },
  },
});
