import { NextResponse } from "next/server";
import { requireCompanyAdmin, getSessionUser } from "@/lib/api-auth";
import { db } from "@/lib/db";

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { error, status, user } = await requireCompanyAdmin();
  if (error) return NextResponse.json({ error }, { status });
  const { id } = await params;
  const body = await req.json();

  // Update professionalAlias + professionalAliases (multi-pro, ej. "JM,AS")
  if (body.professionalAlias !== undefined || body.professionalAliases !== undefined) {
    const data: any = {};
    if (body.professionalAlias !== undefined) data.professionalAlias = body.professionalAlias;
    if (body.professionalAliases !== undefined) data.professionalAliases = body.professionalAliases;
    const plan = await db.plan.update({ where: { id }, data });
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
    try {
      const plan = await db.plan.update({ where: { id }, data: { turn } });
      return NextResponse.json(plan);
    } catch (e: any) {
      if (e.code === "P2002") {
        // Ya existe otra tarjeta con esa sede+fecha+turno (unique) → FUSIONAR (multi-pro):
        // los profesionales de esta tarjeta pasan al CSV de la existente y esta se borra.
        // Nada se pierde (ni profesionales ni notas).
        const other = await db.plan.findUnique({
          where: { sedeId_date_turn: { sedeId: existing.sedeId, date: existing.date, turn } },
        });
        if (other && other.id !== id) {
          const curAliases = (existing.professionalAliases || existing.professionalAlias || "")
            .split(",").map((s: string) => s.trim()).filter(Boolean);
          const otherAliases = (other.professionalAliases || other.professionalAlias || "")
            .split(",").map((s: string) => s.trim()).filter(Boolean);
          const merged = [...otherAliases, ...curAliases.filter((a: string) => !otherAliases.includes(a))];
          // Notas: concatenar si vienen de ambos lados
          const a = (other.notes || "").trim();
          const b = (existing.notes || "").trim();
          const notes = a && b && !a.includes(b) ? `${a} · ${b}` : (a || b);
          const updated = await db.plan.update({
            where: { id: other.id },
            data: { professionalAlias: merged[0] || other.professionalAlias, professionalAliases: merged.join(","), notes },
          });
          await db.plan.delete({ where: { id } });
          return NextResponse.json({ ...updated, result: "merged", mergedFrom: id });
        }
        return NextResponse.json({ error: "conflict" }, { status: 409 });
      }
      throw e;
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
  if (body.date !== undefined) {
    const date = String(body.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return NextResponse.json({ error: "Fecha inválida" }, { status: 400 });
    }
    const existing = await db.plan.findUnique({ where: { id } });
    if (!existing || existing.companyId !== user!.companyId) {
      return NextResponse.json({ error: "No encontrado" }, { status: 404 });
    }
    try {
      const plan = await db.plan.update({ where: { id }, data: { date, order: -1 } });
      return NextResponse.json(plan);
    } catch (e: any) {
      if (e.code === "P2002") {
        return NextResponse.json({
          error: "Ya existe una tarjeta en esa sede/fecha/turno de destino. No se puede mover encima.",
          conflict: true,
        }, { status: 409 });
      }
      throw e;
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
