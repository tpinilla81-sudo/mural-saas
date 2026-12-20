import { db } from "@/lib/db";

// ── Migración runtime Task 90 (una tarjeta por profesional) ──
// Se ejecuta UNA vez por instancia de servidor (idempotente) desde TODAS las rutas que
// leen/escriben Plan (GET/POST plan, PUT plan/[id], bulk, MCP turnos): en Vercel cada
// lambda es una instancia distinta y cualquiera puede recibir la primera petición.
//   1. Asegura la columna legacy professionalAliases (Task 88).
//   2. Suelta la unique vieja (sedeId,date,turn) — puede ser CONSTRAINT o UNIQUE INDEX
//      (Prisma db push crea @@unique como índice único en algunos casos) — permitía UNA
//      tarjeta por casilla.
//   3. Separa las tarjetas CSV "JM,AS" en DOS tarjetas independientes (una por pro).
//   4. Crea la unique nueva (sedeId,date,turn,professionalAlias) — solo impide duplicar
//      el MISMO profesional en la misma casilla.
//   5. Deja professionalAliases = "" en todas las filas (queda como campo legacy).
let planMigrated = false;

// Normaliza una definición SQL para compararla: sin espacios ni comillas, minúsculas
const norm = (s: string) => (s || "").replace(/[\s"`]/g, "").toLowerCase();

export async function ensurePlanMultiCardMigration(force = false) {
  if (planMigrated && !force) return;
  planMigrated = true; // se marca antes para no reintentar en cada petición aunque falle
  try {
    await db.$executeRaw`ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "professionalAliases" TEXT NOT NULL DEFAULT '';`;

    // 2a. Soltar por NOMBRE exacto (el estándar de Prisma) — constraint o índice
    await db.$executeRawUnsafe(`ALTER TABLE "Plan" DROP CONSTRAINT IF EXISTS "Plan_sedeId_date_turn_key"`);
    await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "Plan_sedeId_date_turn_key"`);

    // 2b. Unique CONSTRAINTS de exactamente (sedeId,date,turn) por definición, por si el
    //     nombre no es el estándar. pg_get_constraintdef solo entrecomilla los
    //     identificadores camelCase, ej: UNIQUE ("sedeId", date, turn)
    const uniques = await db.$queryRaw<{ conname: string; def: string }[]>`
      SELECT conname, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE conrelid = '"Plan"'::regclass AND contype = 'u'`;
    for (const u of uniques) {
      const d = norm(u.def);
      if (d === "unique(sedeid,date,turn)") {
        await db.$executeRawUnsafe(`ALTER TABLE "Plan" DROP CONSTRAINT IF EXISTS "${u.conname}"`);
      }
    }

    // 2c. Unique INDEXES de exactamente (sedeId,date,turn) — la unique vieja puede ser un
    //     índice único en vez de una constraint (no aparece en pg_constraint).
    const idxs = await db.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT i.relname AS indexname, pg_get_indexdef(ix.indexrelid) AS indexdef
      FROM pg_index ix
      JOIN pg_class t ON t.oid = ix.indrelid AND t.relname = 'Plan'
      JOIN pg_class i ON i.oid = ix.indexrelid
      WHERE ix.indisunique AND NOT ix.indisprimary`;
    for (const ix of idxs) {
      const d = norm(ix.indexdef);
      // ej: createuniqueindexplan_sedeid_date_turn_keyonplanusingbtree("sedeId",date,turn)
      if (d.includes("(sedeid,date,turn)") && !d.includes("professionalalias")) {
        await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "${ix.indexname}"`);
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

    // 4. Unique nueva (sedeId,date,turn,professionalAlias). Puede existir como constraint
    //    O como índice (por una ejecución anterior); comprobar en ambos sitios.
    const hasNewC = await db.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM pg_constraint
      WHERE conrelid = '"Plan"'::regclass AND contype = 'u' AND conname = 'Plan_sedeId_date_turn_professionalAlias_key'`;
    const hasNewI = await db.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM pg_indexes
      WHERE tablename = 'Plan' AND indexname = 'Plan_sedeId_date_turn_professionalAlias_key'`;
    if (!hasNewC[0]?.n && !hasNewI[0]?.n) {
      await db.$executeRawUnsafe(`ALTER TABLE "Plan" ADD CONSTRAINT "Plan_sedeId_date_turn_professionalAlias_key" UNIQUE ("sedeId", "date", "turn", "professionalAlias")`);
    }

    // 5. Normalizar el campo legacy
    await db.$executeRaw`UPDATE "Plan" SET "professionalAliases" = '' WHERE "professionalAliases" <> ''`;
  } catch (e) {
    console.error("plan multi-card migration:", e);
  }
}
