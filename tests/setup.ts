import { vi } from "vitest";

// `connection()` solo funciona dentro de una petición de Next. Al llamar los
// route handlers directamente en los tests lo convertimos en un no-op.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  connection: async () => {},
}));
