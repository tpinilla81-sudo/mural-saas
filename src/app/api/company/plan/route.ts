import { NextResponse } from "next/server";
import { requireCompanyAdmin, requireCompanyUser } from "@/lib/api-auth";
import { db } from "@/lib/db";

// ── Migración runtime Task 90 (una tarjeta por profesional) ──
// Se ejecuta UNA vez por instancia de servidor (idempotente):
//   1. Asegura la columna legacy professionalAliases (Task 88).
//   2. Suelta la unique vieja (sedeId,date,turn) — permitía UNA tarjeta por casilla.
//   3. Separa las tarjetas CSV "JM,AS" en DOS tarjetas independientes (una por pro).
//   4. Añade la unique nueva (sedeId,date,turn,professionalAlias) — solo impide duplicar
//      el MISMO profesional en la misma casilla.
//   5. Deja professionalAliases = "" en todas las filas (queda como campo legacy).
let planMigrated = false;
async function ensurePlanMultiCardMigration() {
  if (planMigrated) return;
  planMigrated = true; // se marca antes para no reintentar en cada GET aunque falle
  try {
    await db.$executeRaw`ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "professionalAliases" TEXT NOT NULL DEFAULT '';`;
    // 2. Soltar TODAS las unique de exactamente (sedeId,date,turn) — el nombre estándar de
    //    Prisma es Plan_sedeId_date_turn_key, pero se busca por definición por si acaso.
    const uniques = await db.$queryRaw<{ conname: string; def: string }[]>`
      SELECT conname, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE conrelid = 'Plan'::regclass AND contype = 'u'`;
    for (const u of uniques) {
      const d = (u.def || "").replace(/\s+/g, " ").toLowerCase();
      if (d.includes(`unique ("sedeid", "date", "turn")`) || d.includes(`unique ("sedeid","date","turn")`)) {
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

export async function GET(req: Request) {
  // Read access is available to any company user (USER accesses need this for their views)
  const { error, status, user } = await requireCompanyUser();
  if (error) return NextResponse.json({ error }, { status });

  await ensurePlanMultiCardMigration();

  const companyId = user!.companyId!;
  const url = new URL(req.url);
  const year = parseInt(url.searchParams.get("year") || new Date().getFullYear().toString());
  const month = url.searchParams.get("month");

  let where: any = { companyId };
  if (year) {
    where.date = { startsWith: year.toString() };
  }
  if (month) {
    const m = (parseInt(month) + 1).toString().padStart(2, "0");
    where.date = { startsWith: `${year}-${m}` };
  }

  const plans = await db.plan.findMany({
    where,
    include: { sede: true },
    orderBy: { date: "asc" },
  });

  return NextResponse.json(plans);
}

export async function POST(req: Request) {
  const { error, status, user } = await requireCompanyAdmin();
  if (error) return NextResponse.json({ error }, { status });

  const companyId = user!.companyId!;
  const body = await req.json();

  try {
    // Task 90: UNA TARJETA POR PROFESIONAL. Se pueden poner varios profesionales en una
    // casilla (sede/fecha/turno) y cada uno es su PROPIA tarjeta independiente:
    //   · Casilla libre → crear tarjeta nueva.
    //   · Casilla ocupada por OTROS pros → crear OTRA tarjeta (la casilla crece; nada se
    //     fusiona ni se sobrescribe).
    //   · El MISMO pro ya tiene tarjeta en esa casilla → 409 duplicate (no se duplica).
    //   · professionalAliases CSV legacy (Task 88) → se crea una tarjeta POR cada alias.
    //   · notes: se guardan SOLO en la(s) tarjeta(s) nueva(s) — cada tarjeta tiene su nota.
    const aliases: string[] = (body.professionalAliases && String(body.professionalAliases).trim()
      ? String(body.professionalAliases).split(",")
      : [body.professionalAlias]
    ).map((s: string) => s.trim()).filter(Boolean);
    const mainAlias = aliases[0] || body.professionalAlias;
    if (!body.sedeId || !body.date || !body.turn || !mainAlias) {
      return NextResponse.json({ error: "Faltan campos: sedeId, date, turn, professionalAlias" }, { status: 400 });
    }
    if (!["MANANA", "TARDE", "AMBOS"].includes(String(body.turn))) {
      return NextResponse.json({ error: "Turno inválido" }, { status: 400 });
    }
    const notes = typeof body.notes === "string" ? body.notes.slice(0, 2000) : "";

    // Pros que ya tienen tarjeta en esta casilla
    const cell = await db.plan.findMany({
      where: { sedeId: body.sedeId, date: body.date, turn: body.turn },
      select: { professionalAlias: true },
    });
    const cellPros = new Set(cell.map((c: { professionalAlias: string }) => c.professionalAlias));
    const toCreate = aliases.filter((a: string) => !cellPros.has(a));
    const duplicates = aliases.filter((a: string) => cellPros.has(a));

    const created: any[] = [];
    for (const a of toCreate) {
      created.push(await db.plan.create({
        data: { companyId, sedeId: body.sedeId, date: body.date, turn: body.turn, professionalAlias: a, professionalAliases: "", notes },
      }));
    }
    if (created.length === 0) {
      return NextResponse.json({
        error: `${duplicates.join(", ")} ya tiene${duplicates.length === 1 ? "" : "n"} tarjeta en esa casilla (${body.date}, ${body.turn}). No se duplica.`,
        duplicates, result: "duplicate",
      }, { status: 409 });
    }
    const first = created[0];
    return NextResponse.json({
      ...first,
      createdCount: created.length,
      createdIds: created.map(c => c.id),
      createdPros: toCreate,
      duplicates,
      cellPros: [...cellPros],
      result: "created",
    }, { status: 201 });
  } catch (e: any) {
    if (e?.code === "P2002") {
      return NextResponse.json({ error: "Ese profesional ya tiene tarjeta en esa casilla.", result: "duplicate" }, { status: 409 });
    }
    return NextResponse.json({ error: "No se pudo crear el turno: " + (e?.message || String(e)) }, { status: 500 });
  }
}
