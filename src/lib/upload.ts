import { ALLOWED_TYPES, MAX_SIZE } from "@/lib/db";

export type UploadCheck = { ok: true } | { ok: false; status: number; error: string };

/** Comprueba que los primeros bytes correspondan al tipo declarado. */
export function matchesSignature(bytes: Uint8Array, mimeType: string): boolean {
  const ascii = (start: number, len: number) =>
    String.fromCharCode(...bytes.subarray(start, start + len));
  switch (mimeType) {
    case "application/pdf":
      return ascii(0, 5) === "%PDF-";
    case "image/png":
      return bytes[0] === 0x89 && ascii(1, 3) === "PNG";
    case "image/jpeg":
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/gif":
      return ascii(0, 4) === "GIF8";
    case "image/webp":
      return ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP";
    case "image/svg+xml":
      return /<svg[\s>]/i.test(new TextDecoder().decode(bytes.subarray(0, 4096)));
    default:
      return false;
  }
}

export function checkUpload(file: unknown, bytes?: Uint8Array): UploadCheck {
  if (!(file instanceof File)) {
    return { ok: false, status: 400, error: "No se envió ningún archivo." };
  }
  if (!ALLOWED_TYPES.includes(file.type)) {
    return { ok: false, status: 415, error: "Tipo no permitido. Solo imágenes o PDF." };
  }
  if (file.size === 0) {
    return { ok: false, status: 400, error: "El archivo está vacío." };
  }
  if (file.size > MAX_SIZE) {
    return { ok: false, status: 413, error: "El archivo supera 20 MB." };
  }
  if (bytes && !matchesSignature(bytes, file.type)) {
    return {
      ok: false,
      status: 422,
      error: `El contenido no corresponde a un archivo ${file.type === "application/pdf" ? "PDF" : "de imagen"} válido.`,
    };
  }
  return { ok: true };
}
