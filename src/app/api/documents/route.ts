import { connection } from "next/server";
import { listDocuments } from "@/lib/documents";

export async function GET() {
  await connection();
  return Response.json(await listDocuments());
}
