import { NextResponse } from "next/server";
import { requireApiKey } from "@/lib/api-auth";
import { db } from "@/lib/db";

// GET /api/mcp/turnos?fecha=YYYY-MM-DD — lista de turnos (planes) de un día.
// Si no se pasa fecha, devuelve los próximos 7 días desde hoy.
export async function GET(req: Request) {
  const { error, status, companyId } = await requireApiKey("read");
  if (error) return NextResponse.json({ error }, { status });
  const url = new URL(req.url);
  const fecha = url.searchParams.get("fecha");
  let where: any = { companyId };
  if (fecha) {
    where.date = fecha;
  } else {
    // Próximos 7 días desde hoy (Madrid)
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(new Date());
    const d = new Date(today + "T00:00:00");
    d.setDate(d.getDate() + 7);
    const future = d.toISOString().slice(0, 10);
    where.date = { gte: today, lte: future };
  }
  const planes = await db.plan.findMany({
    where,
    orderBy: { date: "asc" },
    include: { sede: { select: { name: true } } },
  });
  // Limpiar y formatear
  return NextResponse.json(planes.map(p => ({
    id: p.id,
    fecha: p.date,
    turno: p.turn === "MANANA" ? "Mañana" : p.turn === "TARDE" ? "Tarde" : "Mañana y Tarde",
    sede: p.sede?.name || "",
    profesional: p.professionalAlias,
    // Multi-pro: lista completa de profesionales de la casilla (ej. "JM,AS")
    profesionales: (p.professionalAliases || p.professionalAlias || "").split(",").map((s: string) => s.trim()).filter(Boolean),
    nota: p.notes || "",
  })));
}

// POST /api/mcp/turnos — crea un turno.
// Body: { fecha: "YYYY-MM-DD", sede: "VIT" (nombre), profesional: "AS" (alias), turno: "MANANA"|"TARDE"|"AMBOS", nota?: "" }
export async function POST(req: Request) {
  const { error, status, companyId } = await requireApiKey("write");
  if (error) return NextResponse.json({ error }, { status });
  try {
    const body = await req.json();
    const fecha = body.fecha;
    const sedeName = body.sede;
    const proAlias = body.profesional;
    const turno = (body.turno || "MANANA").toUpperCase();
    const nota = body.nota || "";
    if (!fecha || !sedeName || !proAlias) {
      return NextResponse.json({ error: "Faltan campos: fecha, sede, profesional" }, { status: 400 });
    }
    if (!["MANANA", "TARDE", "AMBOS"].includes(turno)) {
      return NextResponse.json({ error: "Turno inválido. Usa: MANANA, TARDE, AMBOS" }, { status: 400 });
    }
    const sede = await db.sede.findFirst({ where: { companyId, name: sedeName } });
    if (!sede) return NextResponse.json({ error: `Sede "${sedeName}" no encontrada` }, { status: 404 });
    // Desambiguación de sedes homónimas (hay empresas con varias sedes que se llaman igual
    // pero con tarea distinta, ej. "VIT" Consulta + "VIT" Quirófano):
    // si el nombre coincide con varias, hay que indicar `tarea` para elegir la correcta.
    const mismasNombre = await db.sede.findMany({ where: { companyId, name: sedeName }, select: { id: true, task: true } });
    let sedeIdElegida = sede.id;
    if (mismasNombre.length > 1) {
      const tarea = String(body.tarea || body.task || "").trim();
      const match = tarea ? mismasNombre.find(s => (s.task || "").toLowerCase() === tarea.toLowerCase()) : null;
      if (!match) {
        return NextResponse.json({
          error: `Hay ${mismasNombre.length} sedes llamadas "${sedeName}". Indica "tarea" para elegir: ${mismasNombre.map(s => s.task || "(sin tarea)").join(" | ")}`,
          tareas: mismasNombre.map(s => s.task || ""),
        }, { status: 409 });
      }
      sedeIdElegida = match.id;
    }
    // Verificar que el profesional existe
    const pro = await db.professional.findFirst({ where: { companyId, alias: proAlias } });
    if (!pro) return NextResponse.json({ error: `Profesional "${proAlias}" no encontrado` }, { status: 404 });
    // Multi-pro (Task 89): si la casilla ya tiene tarjeta, AÑADIR el profesional al CSV
    // (no sobrescribir). AMBOS = asegura el pro en Mañana y en Tarde.
    const turns = turno === "AMBOS" ? ["MANANA", "TARDE"] : [turno];
    const out: any[] = [];
    try {
      for (const t of turns) {
        const existing = await db.plan.findUnique({
          where: { sedeId_date_turn: { sedeId: sedeIdElegida, date: fecha, turn: t } },
        });
        let plan;
        if (existing) {
          const current = (existing.professionalAliases || existing.professionalAlias || "")
            .split(",").map((s: string) => s.trim()).filter(Boolean);
          const merged = [...current, ...(!current.includes(proAlias) ? [proAlias] : [])];
          plan = await db.plan.update({
            where: { id: existing.id },
            data: { professionalAlias: merged[0] || proAlias, professionalAliases: merged.join(",") },
          });
        } else {
          plan = await db.plan.create({
            data: { companyId, sedeId: sedeIdElegida, date: fecha, turn: t, professionalAlias: proAlias, professionalAliases: proAlias, notes: nota },
          });
        }
        out.push(plan);
      }
      return NextResponse.json({ ok: true, ids: out.map(p => p.id), msg: `Turnos guardados: ${fecha} ${turno} ${sedeName} ${proAlias}` });
    } catch (e: any) {
      return NextResponse.json({ error: "No se pudo crear el turno: " + (e?.message || String(e)) }, { status: 500 });
    }
  } catch (e: any) {
    return NextResponse.json({ error: "Body inválido: " + (e?.message || String(e)) }, { status: 400 });
  }
}
