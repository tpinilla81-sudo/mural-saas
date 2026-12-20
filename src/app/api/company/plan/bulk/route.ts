import { NextResponse } from "next/server";
import { requireCompanyAdmin } from "@/lib/api-auth";
import { db } from "@/lib/db";
import { ensurePlanMultiCardMigration } from "@/lib/plan-migration";

export async function POST(req: Request) {
  const { error, status, user } = await requireCompanyAdmin();
  if (error) return NextResponse.json({ error }, { status });

  await ensurePlanMultiCardMigration();

  const companyId = user!.companyId!;
  const body = await req.json(); // { assignments: [{ sedeId, date, turn, professionalAlias, professionalAliases? }], removals: [id] }

  // Task 90: una tarjeta por profesional. Cada alias crea SU tarjeta; si el MISMO pro ya
  // tiene tarjeta en esa casilla se salta (skipped). Nada se fusiona ni se sobrescribe.
  const results = { created: 0, skipped: 0, removed: 0 };

  // Remove assignments
  if (body.removals?.length) {
    for (const id of body.removals) {
      await db.plan.delete({ where: { id } }).catch(() => {});
      results.removed++;
    }
  }

  // Create assignments
  if (body.assignments?.length) {
    for (const a of body.assignments) {
      try {
        const aliases: string[] = (a.professionalAliases && String(a.professionalAliases).trim()
          ? String(a.professionalAliases).split(",")
          : [a.professionalAlias]
        ).map((s: string) => s.trim()).filter(Boolean);
        for (const alias of aliases) {
          const existing = await db.plan.findFirst({
            where: { sedeId: a.sedeId, date: a.date, turn: a.turn, professionalAlias: alias },
          });
          if (existing) { results.skipped++; continue; }
          await db.plan.create({
            data: { companyId, sedeId: a.sedeId, date: a.date, turn: a.turn, professionalAlias: alias, professionalAliases: "" },
          });
          results.created++;
        }
      } catch {
        // Otro error — lo ignoramos para no romper el bulk
      }
    }
  }

  return NextResponse.json(results);
}
