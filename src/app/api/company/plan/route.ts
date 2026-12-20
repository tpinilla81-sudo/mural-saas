import { NextResponse } from "next/server";
import { requireCompanyAdmin, requireCompanyUser } from "@/lib/api-auth";
import { db } from "@/lib/db";
import { ensurePlanMultiCardMigration } from "@/lib/plan-migration";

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

  await ensurePlanMultiCardMigration();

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

    // Intento de creación (filtrando los pros que YA están en la casilla).
    // Si un create dispara P2002 SIN que haya duplicado real del mismo pro, es que la
    // unique vieja (una por casilla) seguía viva en esta instancia: se fuerza la migración
    // y se reintenta una vez (auto-reparación, Task 90).
    const attempt = async () => {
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
      return { cellPros: [...cellPros] as string[], toCreate, duplicates, created };
    };
    let out;
    try {
      out = await attempt();
    } catch (e: any) {
      if (e?.code !== "P2002") throw e;
      await ensurePlanMultiCardMigration(true);
      out = await attempt();
    }
    if (out.created.length === 0) {
      return NextResponse.json({
        error: `${out.duplicates.join(", ")} ya tiene${out.duplicates.length === 1 ? "" : "n"} tarjeta en esa casilla (${body.date}, ${body.turn}). No se duplica.`,
        duplicates: out.duplicates, result: "duplicate",
      }, { status: 409 });
    }
    const first = out.created[0];
    return NextResponse.json({
      ...first,
      createdCount: out.created.length,
      createdIds: out.created.map(c => c.id),
      createdPros: out.toCreate,
      duplicates: out.duplicates,
      cellPros: out.cellPros,
      result: "created",
    }, { status: 201 });
  } catch (e: any) {
    return NextResponse.json({ error: "No se pudo crear el turno: " + (e?.message || String(e)) }, { status: 500 });
  }
}
