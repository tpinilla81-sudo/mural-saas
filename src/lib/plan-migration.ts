import { db } from "@/lib/db";

// ── Migración runtime Task 90 (una tarjeta por profesional) ──
// Se ejecuta UNA vez por instancia de servidor (idempotente) desde TODAS las rutas que
// leen/escriben Plan (GET/POST plan, PUT plan/[id], bulk, MCP turnos): en Vercel cada
// lambda es una instancia distinta y cualquiera puede recibir la primera petición.
//   1. Asegura la columna legacy professionalAliases (Task 88).
//   2. Suelta la unique vieja (sedeId,date,turn) — permitía UNA tarjeta por casilla.
//   3. Separa las tarjetas CSV "JM,AS" en DOS tarjetas independientes (una por pro).
//   4. Añade la unique nueva (sedeId,date,turn,professionalAlias) — solo impide duplicar
//      el MISMO profesional en la misma casilla.
//   5. Deja professionalAliases = "" en todas las filas (queda como campo legacy).
let planMigrated = false;

export async function ensurePlanMultiCardMigration() {
  if (planMigrated) return;
  planMigrated = true; // se marca antes para no reintentar en cada petición aunque falle
  try {
    await db.$executeRaw`ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "professionalAliases" TEXT NOT NULL DEFAULT '';`;
    // 2. Soltar TODAS las unique de exactamente (sedeId,date,turn). El nombre estándar de
    //    Prisma es Plan_sedeId_date_turn_key, pero se compara por definición por si acaso.
    //    OJO: pg_get_constraintdef solo entrecomilla los identificadores camelCase, ej:
    //    UNIQUE ("sedeId", date, turn)  →  normalizado sin espacios ni comillas:
    //    unique(sedeid,date,turn)
    const uniques = await db.$queryRaw<{ conname: string; def: string }[]>`
      SELECT conname, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE conrelid = 'Plan'::regclass AND contype = 'u'`;
    for (const u of uniques) {
      const d = (u.def || "").replace(/[\s"]/g, "").toLowerCase();
      if (d === "unique(sedeid,date,turn)") {
        await db.$executeRawUnsafe(`ALTER TABLE "Plan" DROP CONSTRAINT IF EXISTS "${u.conname}"`);
      }
    }
    // 3. Separar tarjetas CSV multi-pro en filas independientes (una por profesional).
    const multi = await db.$queryRaw<{ id: string; companyId: string; sedeId: string; date: string; turn: string; professionalAlias: string; professionalAliases: string; order: number }[]>`
      SELECT id, "companyId", "sedeId", date, turn, "professionalAlias", "professionalAliases", "order"
      FROM "Plan" WHERE "professionalAliases" LIKE '%,%'`;
    for (const row of multi) {
      const csv = String(row.professionalAliases || "").split(",").map(s => s.trim()).filter(Boolean);
      // El pro de la fila SIEMPRE se conserva (por si el CSV y professionalAlias divergen)
      const aliases = [row.professionalAlias, ...csv.filter(a => a !== row.professionalAlias)];
      const extras = aliases.slice(1);
      await db.$executeRaw`UPDATE "Plan" SET "professionalAlias" = ${aliases[0]}, "professionalAliases" = '' WHERE id = ${row.id}`;
      for (const ex of extras) {
        const dup = await db.plan.findFirst({ where: { sedeId: row.sedeId, date: row.date, turn: row.turn, professionalAlias: ex } });
        if (dup) continue;
        // Las notas se quedan en la tarjeta principal; las nuevas nacen sin notas y con el mismo orden manual
        await db.plan.create({
          data: { companyId: row.companyId, sedeId: row.sedeId, date: row.date, turn: row.turn, professionalAlias: ex, professionalAliases: "", notes: "", order: typeof row.order === "number" ? row.order : -1 },
        });
      }
    }
    // 4. Unique nueva (sedeId,date,turn,professionalAlias) si no existe
    const hasNew = await db.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM pg_constraint
      WHERE conrelid = 'Plan'::regclass AND contype = 'u' AND conname = 'Plan_sedeId_date_turn_professionalAlias_key'`;
    if (!hasNew[0]?.n) {
      await db.$executeRawUnsafe(`ALTER TABLE "Plan" ADD CONSTRAINT "Plan_sedeId_date_turn_professionalAlias_key" UNIQUE ("sedeId", "date", "turn", "professionalAlias")`);
    }
    // 5. Normalizar el campo legacy
    await db.$executeRaw`UPDATE "Plan" SET "professionalAliases" = '' WHERE "professionalAliases" <> ''`;
  } catch (e) {
    console.error("plan multi-card migration:", e);
  }
}
