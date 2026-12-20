import { NextResponse } from "next/server";
import { requireCompanyAdmin } from "@/lib/api-auth";
import { db } from "@/lib/db";

export async function POST(req: Request) {
  const { error, status, user } = await requireCompanyAdmin();
  if (error) return NextResponse.json({ error }, { status });

  const companyId = user!.companyId!;
  const body = await req.json(); // { assignments: [{ sedeId, date, turn, professionalAlias, professionalAliases? }], removals: [id] }

  const results = { created: 0, updated: 0, removed: 0, merged: 0 };

  // Remove assignments
  if (body.removals?.length) {
    for (const id of body.removals) {
      await db.plan.delete({ where: { id } }).catch(() => {});
      results.removed++;
    }
  }

  // Create/update assignments
  if (body.assignments?.length) {
    for (const a of body.assignments) {
      try {
        // Multi-pro (Task 89): una casilla puede llevar varios profesionales en el CSV.
        // Si ya hay tarjeta en esa casilla → AÑADIR los pros que falten (no sobrescribir).
        const newAliases: string[] = (a.professionalAliases && String(a.professionalAliases).trim()
          ? String(a.professionalAliases).split(",")
          : [a.professionalAlias]
        ).map((s: string) => s.trim()).filter(Boolean);
        const mainAlias = newAliases[0] || a.professionalAlias;
        const existing = await db.plan.findUnique({
          where: { sedeId_date_turn: { sedeId: a.sedeId, date: a.date, turn: a.turn } },
        });
        if (existing) {
          const current = (existing.professionalAliases || existing.professionalAlias || "")
            .split(",").map((s: string) => s.trim()).filter(Boolean);
          const added = newAliases.filter((x: string) => !current.includes(x));
          const merged = [...current, ...added];
          await db.plan.update({
            where: { id: existing.id },
            data: { professionalAlias: merged[0] || mainAlias, professionalAliases: merged.join(",") },
          });
          if (added.length) results.merged++; else results.updated++;
        } else {
          await db.plan.create({
            data: { companyId, sedeId: a.sedeId, date: a.date, turn: a.turn, professionalAlias: mainAlias, professionalAliases: newAliases.join(",") },
          });
          results.created++;
        }
      } catch (e: any) {
        // Otro error — lo ignoramos para no romper el bulk
      }
    }
  }

  return NextResponse.json(results);
}
