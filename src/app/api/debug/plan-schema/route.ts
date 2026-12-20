import { NextResponse } from "next/server";
import { requireCompanyAdmin } from "@/lib/api-auth";
import { db } from "@/lib/db";

// TEMPORAL (Task 90): diagnostico del esquema real de Plan en producción.
// Devuelve las unique constraints y unique indexes que Postgres tiene para la tabla Plan.
// Se eliminará cuando la migración multi-tarjeta esté verificada.
export async function GET() {
  const { error, status, user } = await requireCompanyAdmin();
  if (error) return NextResponse.json({ error }, { status });
  try {
    const constraints = await db.$queryRaw<{ conname: string; def: string }[]>`
      SELECT conname, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE conrelid = '"Plan"'::regclass AND contype IN ('u','p')`;
    const indexes = await db.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT i.relname AS indexname, pg_get_indexdef(ix.indexrelid) AS indexdef
      FROM pg_index ix
      JOIN pg_class t ON t.oid = ix.indrelid AND t.relname = 'Plan'
      JOIN pg_class i ON i.oid = ix.indexrelid
      WHERE ix.indisunique`;
    const tables = await db.$queryRaw<{ schemaname: string; tablename: string }[]>`
      SELECT schemaname, tablename FROM pg_tables WHERE tablename = 'Plan'`;
    const csvCount = await db.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM "Plan" WHERE "professionalAliases" LIKE '%,%'`;
    return NextResponse.json({
      by: user.email,
      tables,
      constraints,
      indexes,
      csvRows: csvCount[0]?.n,
      searchPath: (await db.$queryRaw<{ sp: string }[]>`SHOW search_path`)[0]?.sp,
    });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 });
  }
}
