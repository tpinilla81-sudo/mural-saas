import { NextResponse } from "next/server";
import { requireCompanyAdmin, requireCompanyUser } from "@/lib/api-auth";
import { db } from "@/lib/db";

export async function GET(req: Request) {
  // Read access is available to any company user (USER accesses need this for their views)
  const { error, status, user } = await requireCompanyUser();
  if (error) return NextResponse.json({ error }, { status });

  const companyId = user!.companyId!;
  const url = new URL(req.url);
  const year = parseInt(url.searchParams.get("year") || new Date().getFullYear().toString());
  const month = url.searchParams.get("month");

  // Migración automática: añadir columna professionalAliases si no existe (multi-pro)
  try {
    await db.$executeRaw`ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "professionalAliases" TEXT NOT NULL DEFAULT '';`;
  } catch {}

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
    // Multi-profesional (Task 88/89): una casilla (sede/fecha/turno) tiene UNA tarjeta
    // que puede llevar VARIOS profesionales (CSV professionalAliases).
    // Reglas:
    //   · Casilla libre → crear tarjeta nueva.
    //   · Casilla ocupada → AÑADIR los profesionales que falten al CSV de la tarjeta
    //     existente (no se sobrescribe ni se pierde nadie). Si ya están todos, no cambia nada.
    //   · notes (opcional): al crear se guarda; al añadir a una tarjeta con notas se CONCATENA.
    const newAliases: string[] = (body.professionalAliases && String(body.professionalAliases).trim()
      ? String(body.professionalAliases).split(",")
      : [body.professionalAlias]
    ).map((s: string) => s.trim()).filter(Boolean);
    const mainAlias = newAliases[0] || body.professionalAlias;
    if (!body.sedeId || !body.date || !body.turn || !mainAlias) {
      return NextResponse.json({ error: "Faltan campos: sedeId, date, turn, professionalAlias" }, { status: 400 });
    }
    const notes = typeof body.notes === "string" ? body.notes.slice(0, 2000) : "";

    const existing = await db.plan.findUnique({
      where: { sedeId_date_turn: { sedeId: body.sedeId, date: body.date, turn: body.turn } },
    });
    if (existing) {
      const current = (existing.professionalAliases || existing.professionalAlias || "")
        .split(",").map((s: string) => s.trim()).filter(Boolean);
      const added = newAliases.filter((a: string) => !current.includes(a));
      const merged = [...current, ...added];
      // Notas: si vienen notas nuevas, se añaden al final de las existentes (sin duplicar)
      let finalNotes = existing.notes || "";
      if (notes) {
        finalNotes = finalNotes
          ? (finalNotes.includes(notes) ? finalNotes : `${finalNotes} · ${notes}`)
          : notes;
      }
      const plan = await db.plan.update({
        where: { id: existing.id },
        data: {
          professionalAlias: merged[0] || mainAlias,
          professionalAliases: merged.join(","),
          notes: finalNotes,
        },
      });
      return NextResponse.json({ ...plan, result: "merged", added, existingPros: current });
    }
    const plan = await db.plan.create({
      data: {
        companyId,
        sedeId: body.sedeId,
        date: body.date,
        turn: body.turn,
        professionalAlias: mainAlias,
        professionalAliases: newAliases.join(","),
        notes,
      },
    });
    return NextResponse.json({ ...plan, result: "created" }, { status: 201 });
  } catch (e: any) {
    return NextResponse.json({ error: "No se pudo crear el turno: " + (e?.message || String(e)) }, { status: 500 });
  }
}
