import { NextResponse } from "next/server";
import { requireCompanyAdmin, getSessionUser } from "@/lib/api-auth";
import { db } from "@/lib/db";
import { ensurePlanMultiCardMigration } from "@/lib/plan-migration";

// Task 90: una tarjeta = UN profesional. NUNCA se fusionan tarjetas:
// dos profesionales en la misma casilla son dos tarjetas independientes.
// La unique (sedeId,date,turn,professionalAlias) solo impide duplicar el MISMO pro,
// y en ese caso se devuelve 409 con mensaje claro.
// Si un update dispara P2002 SIN duplicado real del mismo pro, es que la unique vieja
// (una tarjeta por casilla) seguía viva en esta instancia: se fuerza la migración y se
// reintenta una vez (auto-reparación).

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error, status, user } = await requireCompanyAdmin();
  if (error) return NextResponse.json({ error }, { status });
  await ensurePlanMultiCardMigration();
  const { id } = await params;
  const body = await req.json();

  // Update profesional de ESTA tarjeta (desplegable del editor)
  if (body.professionalAlias !== undefined) {
    const alias = String(body.professionalAlias || "").trim();
    if (!alias) return NextResponse.json({ error: "Falta el profesional" }, { status: 400 });
    const existing = await db.plan.findUnique({ where: { id } });
    if (!existing || existing.companyId !== user!.companyId) {
      return NextResponse.json({ error: "No encontrado" }, { status: 404 });
    }
    const update = () => db.plan.update({ where: { id }, data: { professionalAlias: alias, professionalAliases: "" } });
    try {
      return NextResponse.json(await update());
    } catch (e: any) {
      if (e.code !== "P2002") throw e;
      // ¿Duplicado REAL del mismo pro en esta casilla?
      const realDup = await db.plan.findFirst({ where: { sedeId: existing.sedeId, date: existing.date, turn: existing.turn, professionalAlias: alias, id: { not: id } } });
      if (realDup) {
        return NextResponse.json({ error: `${alias} ya tiene tarjeta en esa casilla (${existing.date}, ${existing.turn}). Elige otro profesional o bórrala primero.`, duplicate: alias, conflict: true }, { status: 409 });
      }
      await ensurePlanMultiCardMigration(true);
      try {
        return NextResponse.json(await update());
      } catch (e2: any) {
        if (e2.code !== "P2002") throw e2;
        return NextResponse.json({ error: `${alias} ya tiene tarjeta en esa casilla (${existing.date}, ${existing.turn}). Elige otro profesional o bórrala primero.`, duplicate: alias, conflict: true }, { status: 409 });
      }
    }
  }
  // Campo legacy (Task 88) — se ignora, cada tarjeta es de un solo pro
  if (body.professionalAliases !== undefined) {
    const plan = await db.plan.update({ where: { id }, data: { professionalAliases: "" } });
    return NextResponse.json(plan);
  }

  // Update turn only (MANANA | TARDE | AMBOS) — chips M/T interactivos de la tarjeta (Task 58)
  if (body.turn !== undefined) {
    const turn = String(body.turn);
    if (!["MANANA", "TARDE", "AMBOS"].includes(turn)) {
      return NextResponse.json({ error: "Turno inválido" }, { status: 400 });
    }
    // El plan debe pertenecer a la empresa del usuario (seguridad)
    const existing = await db.plan.findUnique({ where: { id } });
    if (!existing || existing.companyId !== user!.companyId) {
      return NextResponse.json({ error: "No encontrado" }, { status: 404 });
    }
    const label = turn === "MANANA" ? "Mañana" : turn === "TARDE" ? "Tarde" : "Mañana y Tarde";
    const conflict409 = () => NextResponse.json({
      error: `${existing.professionalAlias} ya tiene tarjeta de ${label} en esta sede y día. No se duplica.`,
      conflict: true,
    }, { status: 409 });
    const update = () => db.plan.update({ where: { id }, data: { turn } });
    try {
      return NextResponse.json(await update());
    } catch (e: any) {
      if (e.code !== "P2002") throw e;
      const realDup = await db.plan.findFirst({ where: { sedeId: existing.sedeId, date: existing.date, turn, professionalAlias: existing.professionalAlias, id: { not: id } } });
      if (realDup) return conflict409();
      await ensurePlanMultiCardMigration(true);
      try {
        return NextResponse.json(await update());
      } catch (e2: any) {
        if (e2.code !== "P2002") throw e2;
        return conflict409();
      }
    }
  }

  // Update notes only (string, max 2000 chars; empty string clears the note)
  if (body.notes !== undefined) {
    const notes = typeof body.notes === "string" ? body.notes.slice(0, 2000) : "";
    // Ensure the plan belongs to the caller's company (security)
    const existing = await db.plan.findUnique({ where: { id }, select: { companyId: true } });
    if (!existing || existing.companyId !== user!.companyId) {
      return NextResponse.json({ error: "No encontrado" }, { status: 404 });
    }
    const plan = await db.plan.update({ where: { id }, data: { notes } });
    return NextResponse.json(plan);
  }

  // Move card to another day (drag & drop o botón MOVER). Al cambiar de día se resetea el orden manual.
  // Si en el destino el MISMO pro ya tiene tarjeta en ese turno → 409.
  // Si hay tarjetas de OTROS pros en esa casilla → se mueve igual: quedan varias tarjetas (Task 90).
  if (body.date !== undefined) {
    const date = String(body.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return NextResponse.json({ error: "Fecha inválida" }, { status: 400 });
    }
    const existing = await db.plan.findUnique({ where: { id } });
    if (!existing || existing.companyId !== user!.companyId) {
      return NextResponse.json({ error: "No encontrado" }, { status: 404 });
    }
    const conflict409 = () => NextResponse.json({
      error: `${existing.professionalAlias} ya tiene tarjeta en esa sede/fecha/turno de destino. No se puede mover encima.`,
      conflict: true,
    }, { status: 409 });
    const update = () => db.plan.update({ where: { id }, data: { date, order: -1 } });
    try {
      return NextResponse.json(await update());
    } catch (e: any) {
      if (e.code !== "P2002") throw e;
      const realDup = await db.plan.findFirst({ where: { sedeId: existing.sedeId, date, turn: existing.turn, professionalAlias: existing.professionalAlias, id: { not: id } } });
      if (realDup) return conflict409();
      await ensurePlanMultiCardMigration(true);
      try {
        return NextResponse.json(await update());
      } catch (e2: any) {
        if (e2.code !== "P2002") throw e2;
        return conflict409();
      }
    }
  }

  return NextResponse.json({ error: "Sin cambios" }, { status: 400 });
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error, status } = await requireCompanyAdmin();
  if (error) return NextResponse.json({ error }, { status });
  const { id } = await params;
  await db.plan.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
