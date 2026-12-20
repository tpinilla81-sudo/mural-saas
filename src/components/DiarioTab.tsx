"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { isProAssignedToSede } from "@/lib/utils";

const AVISO_REASONS = ["BAJA", "FORMACION", "PERMISO", "VACACIONES"] as const;
type AvisoReason = (typeof AVISO_REASONS)[number];

interface Sede {
  id: string;
  name: string;
  city: string;
  province: string;
  task: string;
  color: string;
  morningEnabled: boolean;
  afternoonEnabled: boolean;
  order: number;
  email: string;
  phone: string;
}

interface Professional {
  id: string;
  firstName: string;
  lastName: string;
  alias: string;
  type: string;
  category: string;
  permissions: string;
  assignedSedes: string;
}

interface PlanEntry {
  id: string;
  sedeId: string;
  date: string;
  turn: string;
  professionalAlias: string; // Task 90: cada tarjeta es de UN profesional (una casilla puede tener varias)
}

interface AvisoEntry {
  id: string;
  date: string;
  professionalId: string | null; // nullable: sede-level absences don't have a professional
  sedeId: string;
  turn: string;
  reason: string;
  note?: string;
  professional?: Professional | null;
}

interface Holiday {
  id: string;
  province: string;
  date: string;
}

export default function DiarioTab() {
  const [year, setYear] = useState(new Date().getFullYear());
  const [sedes, setSedes] = useState<Sede[]>([]);
  const [professionals, setProfessionals] = useState<Professional[]>([]);
  const [plans, setPlans] = useState<PlanEntry[]>([]);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [avisos, setAvisos] = useState<AvisoEntry[]>([]);

  // Selected professional for assignment (single-select)
  const [selectedPro, setSelectedPro] = useState("");

  // Multi-select pro visibility filter (like Mensual)
  const [visiblePros, setVisiblePros] = useState<Set<string>>(new Set());
  const [showProDD, setShowProDD] = useState(false);
  const prosLoadedRef = useRef(false);

  // Filters — only sede color circles
  const [filterColors, setFilterColors] = useState<string[]>([]);

  // Aviso creation modal
  const [avisoModal, setAvisoModal] = useState<{ sedeId: string; date: string; turn: string } | null>(null);
  const [avisoReason, setAvisoReason] = useState<AvisoReason>("VACACIONES");
  // Multi-día: se pueden añadir más fechas al mismo aviso (chips)
  const [avisoDates, setAvisoDates] = useState<string[]>([]);
  const [avisoExtraDate, setAvisoExtraDate] = useState("");
  const [avisoNote, setAvisoNote] = useState("");
  // Profesional del modal (puede venir del botón DUPLICAR, no del selector global)
  const [modalPro, setModalPro] = useState<string>("");
  const [savingAviso, setSavingAviso] = useState(false);

  // Slot action dialog (touch-friendly: shows cell details before acting)
  const [slotDialog, setSlotDialog] = useState<{
    kind: "plan" | "aviso";
    id: string;
    sedeId: string;
    sedeName: string;
    date: string;
    turn: string;       // "Mañana" | "Tarde" (display)
    turnRaw: string;    // "MANANA" | "TARDE"
    main: string;
    detail: string;
  } | null>(null);
  // Fecha destino para MOVER la tarjeta desde el diálogo
  const [moveDate, setMoveDate] = useState("");
  // Celda resaltada mientras se arrastra una tarjeta (PC)
  const [dropCell, setDropCell] = useState<string | null>(null);

  // View mode
  const [viewMode, setViewMode] = useState<"full" | "compact">("full");

  // Drag-to-scroll (PC): botón izquierdo del ratón presionado para
  // desplazar el grid arriba/abajo/izquierda/derecha sin usar la barra.
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ x: number; y: number; sx: number; sy: number; moved: boolean } | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const todayRef = useRef<HTMLTableCellElement>(null);

  async function load() {
    const [sRes, pRes, plRes, hRes, aRes] = await Promise.all([
      fetch("/api/company/sedes"),
      fetch("/api/company/professionals"),
      fetch(`/api/company/plan?year=${year}`),
      fetch("/api/company/holidays"),
      fetch("/api/company/avisos"),
    ]);
    if (sRes.ok) setSedes(await sRes.json());
    if (pRes.ok) {
      const p = await pRes.json();
      setProfessionals(p);
      // Initialize visiblePros = all (once)
      if (!prosLoadedRef.current && Array.isArray(p) && p.length > 0) {
        setVisiblePros(new Set(p.map((x: Professional) => x.alias)));
        prosLoadedRef.current = true;
      }
    }
    if (plRes.ok) setPlans(await plRes.json());
    if (hRes.ok) setHolidays(await hRes.json());
    if (aRes.ok) setAvisos(await aRes.json());
  }

  useEffect(() => { load(); }, [year]);

  // Auto-scroll to today after load
  useEffect(() => {
    setTimeout(() => {
      if (todayRef.current && scrollRef.current) {
        const container = scrollRef.current;
        const cell = todayRef.current;
        const left = cell.offsetLeft - container.clientWidth / 3;
        container.scrollTo({ left: Math.max(0, left), behavior: "smooth" });
      }
    }, 300);
  }, [plans, sedes]);

  const DOW = ["D", "L", "M", "X", "J", "V", "S"];
  const daysArr: Date[] = [];
  const curr = new Date(year, 0, 1);
  while (curr.getFullYear() === year) { daysArr.push(new Date(curr)); curr.setDate(curr.getDate() + 1); }

  const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const todayStr = fmt(new Date());
  const isWE = (d: Date) => d.getDay() === 0 || d.getDay() === 6;
  // ── Índices en Map para lookup O(1) en cada celda (7320 celdas × 20 sedes × 366 días) ──
  // Antes cada celda hacía plans.find() y avisos.find() lineales → millones de comparaciones
  // por render. Ahora se construyen una sola vez (useMemo) y cada celda accede en O(1).
  const planByKey = useMemo(() => {
    // Task 90: una casilla puede tener VARIAS tarjetas (una por profesional) → listas
    const m = new Map<string, PlanEntry[]>();
    for (const p of plans) {
      const k = `${p.sedeId}|${p.date}|${p.turn}`;
      const arr = m.get(k);
      if (arr) arr.push(p); else m.set(k, [p]);
    }
    return m;
  }, [plans]);
  const planAmbosByKey = useMemo(() => {
    // Mapa aparte de planes AMBOS para fallback rápido (tarjeta AMBOS sale en M y T)
    const m = new Map<string, PlanEntry[]>();
    for (const p of plans) {
      if (p.turn === "AMBOS") {
        const k = `${p.sedeId}|${p.date}`;
        const arr = m.get(k);
        if (arr) arr.push(p); else m.set(k, [p]);
      }
    }
    return m;
  }, [plans]);
  const avisoByKey = useMemo(() => {
    const m = new Map<string, AvisoEntry>();
    for (const a of avisos) m.set(`${a.sedeId}|${a.date}|${a.turn}`, a);
    return m;
  }, [avisos]);
  const holidaySet = useMemo(() => {
    const s = new Set<string>();
    for (const h of holidays) s.add(`${h.date}|${h.province}`);
    return s;
  }, [holidays]);
  const isFestivo = useCallback((f: string, prov: string) => holidaySet.has(`${f}|${prov}`), [holidaySet]);
  const getPlans = useCallback((sedeId: string, date: string, turn: string): PlanEntry[] => {
    // Turno exacto primero; los planes AMBOS (mañana+tarde) salen en LAS DOS columnas.
    // Task 90: puede haber VARIAS tarjetas (una por profesional) en la misma casilla.
    const exact = planByKey.get(`${sedeId}|${date}|${turn}`) || [];
    const ambos = turn === "MANANA" || turn === "TARDE"
      ? (planAmbosByKey.get(`${sedeId}|${date}`) || [])
      : [];
    return [...exact, ...ambos];
  }, [planByKey, planAmbosByKey]);
  const getAviso = useCallback((sedeId: string, date: string, turn: string) => {
    const t = turn === "MANANA" ? "M" : "T";
    return avisoByKey.get(`${sedeId}|${date}|${t}`);
  }, [avisoByKey]);

  // Compute unique filter values
  const uniqueColors = [...new Set(sedes.map(s => s.color))];

  // Índices de profesionales (lookup O(1) por alias o por id, usado en cada celda)
  const proByAlias = useMemo(() => {
    const m = new Map<string, Professional>();
    for (const p of professionals) m.set(p.alias, p);
    return m;
  }, [professionals]);
  const proById = useMemo(() => {
    const m = new Map<string, Professional>();
    for (const p of professionals) m.set(p.id, p);
    return m;
  }, [professionals]);

  // Apply color filter to sedes
  const filteredSedes = sedes.filter(s => {
    if (filterColors.length > 0 && !filterColors.includes(s.color)) return false;
    return true;
  }).sort((a, b) => a.order - b.order);

  const scrollToToday = () => {
    const now = new Date();
    if (year !== now.getFullYear()) {
      setYear(now.getFullYear());
      // scroll will happen via useEffect after data loads for the new year
      return;
    }
    if (todayRef.current && scrollRef.current) {
      const container = scrollRef.current;
      const cell = todayRef.current;
      const left = cell.offsetLeft - container.clientWidth / 3;
      container.scrollTo({ left: Math.max(0, left), behavior: "smooth" });
    }
  };

  // ── Drag-to-scroll con ratón (PC): botón izquierdo presionado + arrastrar ──
  // Mientras se arrastra, los clicks en celdas se suprimen para no asignar
  // profesionales por error al mover la vista.
  const onDragStart = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;              // solo botón izquierdo
    // Sobre una tarjeta: el arrastre es para MOVER la tarjeta (drag & drop),
    // no para desplazar la vista.
    if ((e.target as HTMLElement)?.closest?.("[data-card]")) return;
    const el = scrollRef.current;
    if (!el) return;
    dragRef.current = {
      x: e.clientX, y: e.clientY,
      sx: el.scrollLeft, sy: el.scrollTop,
      moved: false,
    };
    setDragging(true);
  };

  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current;
      const el = scrollRef.current;
      if (!d || !el) return;
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) d.moved = true;
      el.scrollLeft = d.sx - dx;
      el.scrollTop = d.sy - dy;
    };
    const onUp = () => {
      // Si no se movió, no es drag — restauramos cursor para permitir click normal
      setDragging(false);
      // Limpia el flag con un micro-retraso para que el click siguiente
      // (si lo hay tras soltar sin mover) sea interpretado como click,
      // pero si hubo arrastre real, los clicks que vengan en los próximos
      // ~50ms son suprimidos.
      setTimeout(() => { dragRef.current = null; }, 50);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragging]);

  // Si el drag movió la vista, el siguiente click en una celda NO debe
  // asignar/borrar — se cancela.
  const suppressIfDragged = (e: React.MouseEvent): boolean => {
    if (dragRef.current?.moved) {
      e.preventDefault();
      e.stopPropagation();
      return true;
    }
    return false;
  };

  // ── Atajos de teclado: T = Hoy, flechas = scroll del grid ──
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      // No interferir cuando se está escribiendo en un input/textarea/select
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target as HTMLElement)?.isContentEditable) return;
      const el = scrollRef.current;
      if (!el) return;
      const step = 120;
      if (e.key === "t" || e.key === "T") {
        e.preventDefault();
        scrollToToday();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        el.scrollBy({ left: step, behavior: "smooth" });
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        el.scrollBy({ left: -step, behavior: "smooth" });
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        el.scrollBy({ top: step, behavior: "smooth" });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        el.scrollBy({ top: -step, behavior: "smooth" });
      } else if (e.key === "PageDown") {
        e.preventDefault();
        el.scrollBy({ top: el.clientHeight * 0.9, behavior: "smooth" });
      } else if (e.key === "PageUp") {
        e.preventDefault();
        el.scrollBy({ top: -el.clientHeight * 0.9, behavior: "smooth" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [year]);

  // ── Rueda con Shift = scroll horizontal (para ratones sin rueda horizontal) ──
  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.shiftKey) {
      const el = scrollRef.current;
      if (el) {
        el.scrollLeft += e.deltaY;
        // No preventDefault aquí: React WheelEvent es passive; Shift+wheel
        // ya hace scroll horizontal en la mayoría de navegadores.
      }
    }
  };

  // Click on a plan slot (assign professional)
  // Abrir el diálogo de UNA tarjeta concreta (Task 90: cada tarjeta es de un pro)
  const openPlanDialog = (plan: PlanEntry, sedeId: string, date: string, turn: string) => {
    const sede = sedes.find(s => s.id === sedeId);
    const pro = professionals.find(p => p.alias === plan.professionalAlias);
    setMoveDate(date);
    setSlotDialog({
      kind: "plan",
      id: plan.id,
      sedeId,
      sedeName: sede?.name || "",
      date,
      turn: plan.turn === "TARDE" ? "Tarde" : plan.turn === "AMBOS" ? "Mañana y Tarde" : "Mañana",
      turnRaw: turn,
      main: plan.professionalAlias,
      detail: pro ? `${pro.firstName} ${pro.lastName}` : "",
    });
  };

  const handleSlotClick = async (sedeId: string, date: string, turn: string) => {
    const list = getPlans(sedeId, date, turn);
    // Task 90: si el pro seleccionado YA tiene tarjeta en esta casilla → abrir SU diálogo.
    const mine = selectedPro ? list.find(p => p.professionalAlias === selectedPro) : undefined;
    if (mine) { openPlanDialog(mine, sedeId, date, turn); return; }
    if (!selectedPro) {
      // Sin pro seleccionado: abrir la primera tarjeta de la casilla (si hay)
      if (list.length > 0) openPlanDialog(list[0], sedeId, date, turn);
      return;
    }
    // Pro seleccionado sin tarjeta aquí → crear SU tarjeta (aunque haya tarjetas de otros
    // pros: quedan apiladas, una por profesional)
    const sede = sedes.find(s => s.id === sedeId);
    const pro = proByAlias.get(selectedPro);
    // Validación 1: festivo/finde (igual que V.MENSUAL) — pregunta antes de asignar
    if (isWE(new Date(date)) || (sede && isFestivo(date, sede.province))) {
      if (!confirm("Es festivo/fin de semana. ¿Continuar?")) return;
    }
    // Validación 2: profesional no adjudicado a la sede — pregunta antes
    if (sede && pro && !isProAssignedToSede(pro.assignedSedes, sede.name)) {
      if (!confirm(`${pro.alias} no está adjudicado a ${sede.name}. ¿Continuar?`)) return;
    }
    const r = await fetch("/api/company/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sedeId, date, turn, professionalAlias: selectedPro }),
    });
    if (!r.ok) {
      const b = await r.json().catch(() => ({} as any));
      alert(b.error || "No se pudo guardar el turno.");
    }
    load();
  };

  // Open aviso modal
  const openAvisoModal = (sedeId: string, date: string, turn: string) => {
    const existing = getAviso(sedeId, date, turn);
    if (existing) {
      const sede = sedes.find(s => s.id === sedeId);
      const pro = professionals.find(p => p.id === existing.professionalId);
      setMoveDate(date);
      setSlotDialog({
        kind: "aviso",
        id: existing.id,
        sedeId,
        sedeName: sede?.name || "",
        date,
        turn: turn === "MANANA" ? "Mañana" : "Tarde",
        turnRaw: turn,
        main: (existing.reason || "AUSENCIA").toUpperCase(),
        detail: [pro ? `${pro.alias} - ${pro.firstName} ${pro.lastName}`.trim() : "Sin profesional (cierre de sede)", existing.note ? `📝 ${existing.note}` : ""].filter(Boolean).join(" · "),
      });
      return;
    }
    setAvisoModal({ sedeId, date, turn });
    setAvisoReason("VACACIONES");
    setAvisoDates([date]);
    setAvisoExtraDate("");
    setAvisoNote("");
    setModalPro("");
  };

  // ── Borrar la tarjeta del diálogo (con confirmación, como en V.MENSUAL) ──
  const deleteFromDialog = async () => {
    if (!slotDialog) return;
    const isPlan = slotDialog.kind === "plan";
    const what = isPlan ? "el turno" : "el aviso";
    if (!confirm(`¿Borrar ${what} de ${slotDialog.main} en ${slotDialog.sedeName} (${slotDialog.date} · ${slotDialog.turn})?`)) return;
    try {
      const res = await fetch(isPlan ? `/api/company/plan/${slotDialog.id}` : `/api/company/avisos/${slotDialog.id}`, { method: "DELETE" });
      if (res.ok) { setSlotDialog(null); load(); }
      else alert("No se pudo borrar la tarjeta.");
    } catch { alert("Error de red al borrar la tarjeta."); }
  };

  // ── Mover la tarjeta del diálogo a otro día (input de fecha) ──
  const moveFromDialog = async () => {
    if (!slotDialog || !moveDate || moveDate === slotDialog.date) return;
    const isPlan = slotDialog.kind === "plan";
    // Task 90: conflicto SOLO si el MISMO profesional ya tiene tarjeta en el destino
    const moved = isPlan ? plans.find(p => p.id === slotDialog.id) : undefined;
    const conflict = isPlan && moved
      ? plans.some(p => p.id !== moved.id && p.sedeId === moved.sedeId && p.date === moveDate && p.turn === moved.turn && p.professionalAlias === moved.professionalAlias)
      : avisos.some(a => a.id !== slotDialog.id && a.sedeId === slotDialog.sedeId && a.date === moveDate && a.turn === (slotDialog.turnRaw === "MANANA" ? "M" : "T"));
    if (conflict) { alert("Ese profesional ya tiene una tarjeta ese día en ese turno. Bórrala primero."); return; }
    try {
      const res = await fetch(isPlan ? `/api/company/plan/${slotDialog.id}` : `/api/company/avisos/${slotDialog.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: moveDate }),
      });
      if (res.ok) { setSlotDialog(null); load(); }
      else alert("No se pudo mover la tarjeta.");
    } catch { alert("Error de red al mover la tarjeta."); }
  };

  // ── Soltar una tarjeta en otra celda (PC: drag & drop → mover a otro día) ──
  const handleDrop = async (e: React.DragEvent, targetDate: string) => {
    e.preventDefault();
    setDropCell(null);
    let data: { kind?: string; id?: string } = {};
    try { data = JSON.parse(e.dataTransfer.getData("text/plain") || "{}"); } catch { return; }
    if (!data?.id || !data?.kind) return;
    const isPlan = data.kind === "plan";
    const plan = isPlan ? plans.find(p => p.id === data.id) : undefined;
    const aviso = !isPlan ? avisos.find(a => a.id === data.id) : undefined;
    const card = plan || aviso;
    if (!card || card.date === targetDate) return;
    // Task 90: conflicto SOLO si el MISMO profesional ya tiene tarjeta en el destino
    const conflict = plan
      ? plans.some(p => p.id !== plan.id && p.sedeId === plan.sedeId && p.date === targetDate && p.turn === plan.turn && p.professionalAlias === plan.professionalAlias)
      : aviso
        ? avisos.some(a => a.id !== aviso.id && a.sedeId === aviso.sedeId && a.date === targetDate && a.turn === aviso.turn)
        : false;
    if (conflict) { alert("Ese profesional ya tiene una tarjeta ese día en ese turno. Bórrala primero."); return; }
    try {
      const res = await fetch(isPlan ? `/api/company/plan/${data.id}` : `/api/company/avisos/${data.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: targetDate }),
      });
      if (res.ok) load();
      else alert("No se pudo mover la tarjeta.");
    } catch { alert("Error de red al mover la tarjeta."); }
  };

  const addExtraDate = (d: string) => {
    if (!d || avisoDates.includes(d)) return;
    setAvisoDates(ds => [...ds, d].sort());
    setAvisoExtraDate("");
  };

  // Confirm aviso creation — GUARDADO OPTIMISTA + multi-día
  const confirmAviso = async () => {
    if (!avisoModal || savingAviso || avisoDates.length === 0) return;
    // Validación: festivo/finde en cualquier fecha del aviso — pregunta antes (igual que V.MENSUAL)
    const sede = sedes.find(s => s.id === avisoModal.sedeId);
    const hayFestivoOFinde = avisoDates.some(d => {
      const dt = new Date(d);
      return isWE(dt) || (sede ? isFestivo(d, sede.province) : false);
    });
    if (hayFestivoOFinde) {
      if (!confirm("Alguna fecha es festivo/fin de semana. ¿Continuar?")) return;
    }
    setSavingAviso(true);
    const t = avisoModal.turn === "MANANA" ? "M" : "T";
    const alias = modalPro || selectedPro;
    const pro = alias ? professionals.find(p => p.alias === alias) : null;

    // 1) Tarjetas temporales AL INSTANTE (sin esperar al servidor)
    const tempIds = avisoDates.map(d => `tmp-${d}-${t}`);
    setAvisos(prev => [
      ...prev,
      ...avisoDates.map(d => ({
        id: `tmp-${d}-${t}`,
        date: d,
        professionalId: pro?.id || null,
        sedeId: avisoModal.sedeId,
        turn: t,
        reason: avisoReason,
        note: avisoNote,
        professional: pro || null,
      } as AvisoEntry)),
    ]);
    setAvisoModal(null);
    setSavingAviso(false);

    // 2) Persistencia en segundo plano: sustituimos tmp → real
    let failed = 0;
    for (const d of avisoDates) {
      try {
        const res = await fetch("/api/company/avisos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            date: d,
            professionalId: pro?.id || null,
            sedeId: avisoModal.sedeId,
            turn: t,
            reason: avisoReason,
            note: avisoNote,
          }),
        });
        if (!res.ok) { failed++; continue; }
        const created = await res.json();
        setAvisos(prev => prev.map(a => (a.id === `tmp-${d}-${t}` ? created : a)));
      } catch {
        failed++;
      }
    }
    if (failed > 0) {
      // revertimos los temporales y recargamos estado real del servidor
      setAvisos(prev => prev.filter(a => !tempIds.includes(a.id)));
      alert(`No se pudieron guardar ${failed} aviso(s). Se han revertido.`);
      load();
    }
  };

  // Avisos now use a single uniform color regardless of reason
  const getAvisoColor = (_reason: string) => "bg-red-700/70 text-red-100 border-red-400";

  // Get aviso reason short label
  const getAvisoLabel = (reason: string) => {
    switch (reason) {
      case "BAJA": return "BAJ";
      case "FORMACION": return "FOR";
      case "PERMISO": return "PER";
      case "VACACIONES": return "VAC";
      default: return reason.substring(0, 3).toUpperCase();
    }
  };

  // Count assignments per professional for current view
  const proCounts: Record<string, { morning: number; afternoon: number; avisos: number }> = {};
  professionals.forEach(p => { proCounts[p.alias] = { morning: 0, afternoon: 0, avisos: 0 }; });
  filteredSedes.forEach(sede => {
    daysArr.forEach(d => {
      const f = fmt(d);
      const plansM = getPlans(sede.id, f, "MANANA");
      const plansT = getPlans(sede.id, f, "TARDE");
      plansM.forEach(p => { if (proCounts[p.professionalAlias]) proCounts[p.professionalAlias].morning++; });
      plansT.forEach(p => { if (proCounts[p.professionalAlias]) proCounts[p.professionalAlias].afternoon++; });
      const avisoM = getAviso(sede.id, f, "MANANA");
      const avisoT = getAviso(sede.id, f, "TARDE");
      if (avisoM) {
        const pro = professionals.find(p => p.id === avisoM.professionalId);
        if (pro && proCounts[pro.alias]) proCounts[pro.alias].avisos++;
      }
      if (avisoT) {
        const pro = professionals.find(p => p.id === avisoT.professionalId);
        if (pro && proCounts[pro.alias]) proCounts[pro.alias].avisos++;
      }
    });
  });

  const cellW = viewMode === "compact" ? "min-w-[28px] sm:min-w-[44px]" : "min-w-[36px] sm:min-w-[60px]";
  const cellH = viewMode === "compact" ? "h-[32px] sm:h-[44px]" : "h-[44px] sm:h-[60px]";
  const textSize = viewMode === "compact" ? "text-[6px] sm:text-[8px]" : "text-[7px] sm:text-[9px]";

  return (
    <div className="flex flex-col h-full overflow-hidden border border-slate-700 rounded-xl bg-slate-800/50">
      {/* ═══ Toolbar ═══ */}
      <div className="bg-slate-900 p-2 sm:p-3 border-b border-slate-700 shrink-0">
        <div className="flex gap-2 sm:gap-3 items-end flex-wrap">
          {/* Year */}
          <div>
            <label className="block text-[10px] sm:text-xs font-extrabold text-blue-400 uppercase mb-1">AÑO</label>
            <select value={year} onChange={e => setYear(parseInt(e.target.value))} className="w-16 sm:w-20 px-1.5 sm:px-2 py-1.5 sm:py-2 bg-slate-800 border border-slate-600 rounded text-white text-xs">
              {Array.from({ length: 15 }, (_, i) => 2026 + i).map(y => <option key={y} value={y}>{y}</option>)}
            </select>
          </div>

          {/* Professional selector (for assignment) */}
          <div className="flex-1 min-w-[120px] sm:min-w-0 sm:flex-none">
            <label className="block text-[10px] sm:text-xs font-extrabold text-blue-400 uppercase mb-1">ASIGNAR PRO</label>
            <select value={selectedPro} onChange={e => setSelectedPro(e.target.value)} className="w-full sm:w-52 px-1.5 sm:px-2 py-1.5 sm:py-2 bg-slate-800 border-2 border-amber-500 rounded text-white text-xs font-bold">
              <option value="">-- SELEC --</option>
              {professionals.sort((a, b) => a.alias.localeCompare(b.alias)).map(p => (
                <option key={p.id} value={p.alias}>{p.alias} - {p.firstName}</option>
              ))}
            </select>
          </div>

          {/* Multi-select pro visibility filter (like Mensual) */}
          <div className="relative flex-1 min-w-[140px] sm:flex-none">
            <label className="block text-[10px] sm:text-xs font-extrabold text-blue-400 uppercase mb-1">VER PROFESIONALES</label>
            <button
              onClick={() => setShowProDD(v => !v)}
              className="w-full sm:min-w-[220px] px-2 py-1.5 sm:py-2 bg-slate-800 border border-slate-600 rounded text-white text-xs font-bold flex justify-between items-center"
            >
              <span>{visiblePros.size === professionals.length ? `Todos (${professionals.length})` : `${visiblePros.size}/${professionals.length} pros`}</span>
              <span className="text-amber-500">▼</span>
            </button>
            {showProDD && (
              <div className="absolute top-full mt-1 left-0 right-0 sm:min-w-[280px] sm:right-auto max-h-[300px] overflow-y-auto bg-slate-900 border border-amber-500 rounded-lg z-50 shadow-2xl p-2">
                <div className="flex gap-1 pb-2 mb-2 border-b border-slate-700">
                  <button
                    onClick={() => setVisiblePros(new Set(professionals.map(p => p.alias)))}
                    className="flex-1 bg-slate-800 hover:bg-amber-500 hover:text-black text-xs px-2 py-1 rounded font-bold"
                  >TODOS</button>
                  <button
                    onClick={() => setVisiblePros(new Set())}
                    className="flex-1 bg-slate-800 hover:bg-amber-500 hover:text-black text-xs px-2 py-1 rounded font-bold"
                  >NINGUNO</button>
                  <button
                    onClick={() => {
                      // Only pros with at least one plan this year
                      const withPlans = new Set(plans.map(p => p.professionalAlias).filter(Boolean));
                      setVisiblePros(withPlans);
                    }}
                    className="flex-1 bg-slate-800 hover:bg-amber-500 hover:text-black text-xs px-2 py-1 rounded font-bold"
                  >CON TURNOS</button>
                </div>
                {professionals.sort((a, b) => a.alias.localeCompare(b.alias)).map(p => {
                  const count = proCounts[p.alias] ? (proCounts[p.alias].morning + proCounts[p.alias].afternoon) : 0;
                  return (
                    <label key={p.id} className="flex items-center gap-2 px-2 py-1.5 cursor-pointer hover:bg-slate-800 rounded">
                      <input
                        type="checkbox"
                        checked={visiblePros.has(p.alias)}
                        onChange={() => {
                          const n = new Set(visiblePros);
                          n.has(p.alias) ? n.delete(p.alias) : n.add(p.alias);
                          setVisiblePros(n);
                        }}
                        className="accent-amber-500 w-3.5 h-3.5"
                      />
                      <span className="text-xs font-bold w-8 shrink-0">{p.alias}</span>
                      <span className="text-[10px] text-slate-400 flex-1 truncate">{p.firstName} {p.lastName}</span>
                      <span className={`text-[10px] font-bold ${count > 0 ? 'text-green-400' : 'text-slate-600'}`}>{count}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {/* Today button */}
          <button onClick={scrollToToday}
            className="bg-amber-500 hover:bg-amber-400 text-black font-black px-3 sm:px-4 py-1.5 sm:py-2 rounded-lg text-xs sm:text-sm transition shrink-0">
            HOY
          </button>

          {/* View mode toggle */}
          <button onClick={() => setViewMode(v => v === "full" ? "compact" : "full")}
            className="bg-slate-700 hover:bg-slate-600 text-white font-bold px-2 sm:px-3 py-1.5 sm:py-2 rounded-lg text-[10px] sm:text-xs transition shrink-0">
            {viewMode === "full" ? "▦" : "▤"} <span className="hidden sm:inline">{viewMode === "full" ? "Compacto" : "Normal"}</span>
          </button>
        </div>

        {/* Color filter quick access (always visible) + Legend */}
        <div className="flex gap-2 mt-2 items-center flex-wrap shrink-0">
          <span className="text-[10px] text-slate-500 font-bold uppercase">Filtrar:</span>
          {uniqueColors.map(c => {
            const sedeNames = sedes.filter(s => s.color === c).map(s => s.name);
            return (
              <div key={c} onClick={() => setFilterColors(f => f.includes(c) ? f.filter(x => x !== c) : [...f, c])}
                className="w-5 h-5 rounded-full cursor-pointer transition-transform hover:scale-125"
                title={sedeNames.join(", ")}
                style={{ background: c, border: filterColors.includes(c) ? "2px solid white" : "1px solid #555" }} />
            );
          })}
          {filterColors.length > 0 && (
            <button onClick={() => setFilterColors([])} className="text-[10px] text-slate-400 hover:text-white font-bold">✕ Limpiar</button>
          )}

          {/* Legend */}
          <div className="hidden sm:flex text-[10px] text-slate-400 items-center gap-3 ml-auto">
            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-purple-500/15 border border-purple-400 inline-block" /> Finde</span>
            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-red-500/20 border border-red-400 inline-block" /> Festivo</span>
            <span className="text-slate-400">🖱️ Arrastra una tarjeta a otro día · click en tarjeta: borrar o mover</span>
            <span className="flex items-center gap-1 text-slate-500" title="Atajos de teclado">
              <kbd className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-600 text-[9px] font-bold text-slate-300">T</kbd>
              <span>Hoy</span>
              <kbd className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-600 text-[9px] font-bold text-slate-300">←↑↓→</kbd>
              <span>Vista</span>
              <kbd className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-600 text-[9px] font-bold text-slate-300">Drag</kbd>
              <span>Vista</span>
            </span>
          </div>
        </div>

        {/* Mobile legend (compact) */}
        <div className="sm:hidden flex gap-2 mt-1 overflow-x-auto text-[8px] text-slate-400 pb-1">
          <span className="flex items-center gap-0.5 shrink-0"><span className="w-2 h-2 rounded bg-purple-500/15 inline-block" />WE</span>
          <span className="flex items-center gap-0.5 shrink-0"><span className="w-2 h-2 rounded bg-red-500/20 inline-block" />Fest</span>
          <span className="shrink-0 font-bold text-amber-400/90">Toca tarjeta: borrar · mover</span>
        </div>
      </div>

      {/* ═══ Calendar grid ═══ */}
      <div
        className={`flex-1 overflow-auto relative diario-scroll diario-drag ${dragging ? "dragging" : ""}`}
        ref={scrollRef}
        onMouseDown={onDragStart}
        onWheel={onWheel}
      >
        {/* border-separate (no collapse): imprescindible para que sticky funcione en todos los navegadores */}
        <table className="border-separate border-spacing-0">
          <thead>
            <tr>
              {/* Sede label column - compact on mobile. Fija arriba E izquierda (esquina) */}
              <th className="sticky left-0 top-0 z-30 bg-black border-r-[3px] border-amber-500 px-0.5 sm:px-3 py-1 sm:py-2 text-[9px] sm:text-xs text-blue-400 font-bold text-left w-[78px] sm:w-[200px] min-w-[78px] sm:min-w-[200px]">
                SEDES
              </th>
              {daysArr.map((d, i) => {
                const f = fmt(d);
                const isToday = f === todayStr;
                return (
                  <th key={i} ref={isToday ? todayRef : undefined}
                    className={`sticky top-0 z-20 ${isToday ? "bg-amber-500 !text-black" : "bg-slate-900"} ${cellW} px-0 py-1 sm:py-2 ${viewMode === "compact" ? "text-[6px] sm:text-[8px]" : "text-[7px] sm:text-[9px]"} font-bold text-center border-b-2 border-slate-700`}>
                    {DOW[d.getDay()]}<br />{d.getDate()}/{d.getMonth() + 1}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {filteredSedes.map(sede => {
              return (
                <tr key={sede.id}>
                  {/* Sede label - compact on mobile (nombre + tarea visibles) */}
                  <td className="sticky left-0 z-10 bg-black border-r-[3px] border-amber-500 px-0.5 sm:px-3 py-0.5 sm:py-2 border-b-2 border-white/90">
                    {/* Mobile: nombre + tarea */}
                    <div className="sm:hidden" style={{ borderLeft: `3px solid ${sede.color}`, paddingLeft: 3 }}>
                      <div className="font-bold text-[9px] leading-tight text-white truncate max-w-[66px]">{sede.name}</div>
                      {sede.task && (
                        <div className="text-[7px] text-slate-400 leading-tight truncate max-w-[66px]">{sede.task}</div>
                      )}
                    </div>
                    {/* Desktop: full view */}
                    <div className="hidden sm:block">
                      <div className="font-bold text-sm" style={{ borderLeft: `8px solid ${sede.color}`, paddingLeft: 8 }}>{sede.name}</div>
                      <div className="text-[10px] text-slate-400">{sede.task}</div>
                    </div>
                  </td>
                  {daysArr.map((d, i) => {
                    const f = fmt(d);
                    const we = isWE(d);
                    const fest = isFestivo(f, sede.province);
                    const plansM = getPlans(sede.id, f, "MANANA");
                    const plansT = getPlans(sede.id, f, "TARDE");
                    const avisoM = getAviso(sede.id, f, "MANANA");
                    const avisoT = getAviso(sede.id, f, "TARDE");
                    const isToday = f === todayStr;

                    // Multi-select visibility filter: dim cells where assigned pro is not in visiblePros
                    // Task 90: cada tarjeta es de UN pro; una casilla puede tener VARIAS tarjetas apiladas
                    const visMatchList = (list: PlanEntry[]) => list.length === 0 || visiblePros.size === 0 || list.some(p => visiblePros.has(p.professionalAlias));
                    const visMatchM = visMatchList(plansM);
                    const visMatchT = visMatchList(plansT);
                    const dimCell = !visMatchM && !visMatchT;
                    const chipDim = (p: PlanEntry) => (visiblePros.size > 0 && !visiblePros.has(p.professionalAlias)) ? "opacity-30" : "";

                    // Chip de UNA tarjeta (una por profesional; se apilan y la celda crece)
                    const planChip = (p: PlanEntry, isMorning: boolean) => {
                      const proObj = proByAlias.get(p.professionalAlias);
                      const proName = proObj ? `${proObj.firstName || ''} ${proObj.lastName || ''}`.trim() : '';
                      return (
                        <div
                          key={p.id}
                          onClick={(e) => { if (suppressIfDragged(e)) return; openPlanDialog(p, sede.id, f, isMorning ? "MANANA" : "TARDE"); }}
                          draggable
                          data-card="1"
                          onDragStart={(e) => { e.dataTransfer.setData("text/plain", JSON.stringify({ kind: "plan", id: p.id })); e.dataTransfer.effectAllowed = "move"; }}
                          onDragEnd={() => setDropCell(null)}
                          className={`${viewMode === "compact" ? "h-4 sm:h-5" : "h-5 sm:h-6"} w-[85%] rounded flex items-center justify-center ${textSize} font-bold cursor-pointer transition animate-[fadeIn_.25s_ease-out] text-black border border-white ${chipDim(p)}`}
                          style={{ background: sede.color }}
                          title={`${p.professionalAlias}${proName ? " - " + proName : ""}${p.turn === "AMBOS" ? " (Mañana y Tarde)" : ""}\nClick: borrar o mover · arrastra a otro día`}
                        >
                          {p.professionalAlias}
                        </div>
                      );
                    };

                    return (
                      <td key={i} className={`diario-cell border-b-2 border-white/90 ${cellH} ${cellW} p-0.5 sm:p-1 ${we ? "bg-purple-500/15" : ""} ${fest ? "bg-red-500/20" : ""} ${isToday && !we && !fest ? "ring-1 ring-amber-500/50" : ""} ${dimCell ? "opacity-20" : ""} ${dropCell === `${sede.id}-${f}` ? "!ring-2 !ring-inset !ring-amber-400 bg-amber-500/20" : ""}`}
                        onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; if (dropCell !== `${sede.id}-${f}`) setDropCell(`${sede.id}-${f}`); }}
                        onDrop={(e) => handleDrop(e, f)}
                      >
                        <div className="flex flex-col gap-0.5 items-center justify-center">
                          {sede.morningEnabled && (
                            avisoM ? (
                              <div
                                onClick={(e) => { if (suppressIfDragged(e)) return; openAvisoModal(sede.id, f, "MANANA"); }}
                                draggable
                                data-card="1"
                                onDragStart={(e) => { e.dataTransfer.setData("text/plain", JSON.stringify({ kind: "aviso", id: avisoM.id })); e.dataTransfer.effectAllowed = "move"; }}
                                onDragEnd={() => setDropCell(null)}
                                className={`${viewMode === "compact" ? "h-4 sm:h-5" : "h-5 sm:h-6"} w-[85%] rounded flex items-center justify-center ${textSize} font-bold cursor-pointer transition animate-[fadeIn_.25s_ease-out] ${getAvisoColor(avisoM.reason)}`}
                                title={`${avisoM.reason || "Aviso"}${avisoM.professionalId ? " - " + (proById.get(avisoM.professionalId)?.alias || "") : " (sede)"}${avisoM.note ? `\n📝 ${avisoM.note}` : ""}\nClick: borrar o mover · arrastra a otro día`}
                              >
                                {getAvisoLabel(avisoM.reason)}
                              </div>
                            ) : plansM.length > 0 ? (
                              <div className="flex flex-col gap-0.5 items-center w-full">
                                {plansM.map(p => planChip(p, true))}
                              </div>
                            ) : (
                              <div
                                onClick={(e) => { if (suppressIfDragged(e)) return; handleSlotClick(sede.id, f, "MANANA"); }}
                                className={`${viewMode === "compact" ? "h-4 sm:h-5" : "h-5 sm:h-6"} w-[85%] rounded flex items-center justify-center ${textSize} font-bold cursor-pointer transition text-white/20 border border-white/5`}
                                style={{ borderLeft: "2px solid #3b82f6" }}
                                title="Mañana (sin asignar)"
                              >
                                M
                              </div>
                            )
                          )}
                          {sede.afternoonEnabled && (
                            avisoT ? (
                              <div
                                onClick={(e) => { if (suppressIfDragged(e)) return; openAvisoModal(sede.id, f, "TARDE"); }}
                                draggable
                                data-card="1"
                                onDragStart={(e) => { e.dataTransfer.setData("text/plain", JSON.stringify({ kind: "aviso", id: avisoT.id })); e.dataTransfer.effectAllowed = "move"; }}
                                onDragEnd={() => setDropCell(null)}
                                className={`${viewMode === "compact" ? "h-4 sm:h-5" : "h-5 sm:h-6"} w-[85%] rounded flex items-center justify-center ${textSize} font-bold cursor-pointer transition animate-[fadeIn_.25s_ease-out] ${getAvisoColor(avisoT.reason)}`}
                                title={`${avisoT.reason || "Aviso"}${avisoT.professionalId ? " - " + (proById.get(avisoT.professionalId)?.alias || "") : " (sede)"}${avisoT.note ? `\n📝 ${avisoT.note}` : ""}\nClick: borrar o mover · arrastra a otro día`}
                              >
                                {getAvisoLabel(avisoT.reason)}
                              </div>
                            ) : plansT.length > 0 ? (
                              <div className="flex flex-col gap-0.5 items-center w-full">
                                {plansT.map(p => planChip(p, false))}
                              </div>
                            ) : (
                              <div
                                onClick={(e) => { if (suppressIfDragged(e)) return; handleSlotClick(sede.id, f, "TARDE"); }}
                                className={`${viewMode === "compact" ? "h-4 sm:h-5" : "h-5 sm:h-6"} w-[85%] rounded flex items-center justify-center ${textSize} font-bold cursor-pointer transition text-white/20 border border-white/5`}
                                style={{ borderLeft: "2px solid #f59e0b" }}
                                title="Tarde (sin asignar)"
                              >
                                T
                              </div>
                            )
                          )}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* ═══ Slot action dialog (details + confirm, touch friendly) ═══ */}
      {slotDialog && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 p-3" onClick={() => setSlotDialog(null)}>
          <div className="bg-slate-800 border border-slate-600 rounded-xl p-4 sm:p-6 w-full max-w-sm space-y-4 shadow-2xl" onClick={e => e.stopPropagation()}>
            <div className="border-b border-slate-600 pb-2">
              <h3 className="text-white font-bold text-base">
                {slotDialog.kind === "plan" ? "Asignación de turno" : "Aviso / Ausencia"}
              </h3>
              <p className="text-[11px] text-slate-400 font-bold uppercase tracking-wide">
                {slotDialog.date} · {slotDialog.turn} · {slotDialog.sedeName}
              </p>
            </div>
            <div>
              <div className="text-white font-black text-lg">{slotDialog.main}</div>
              {slotDialog.detail && <div className="text-xs text-slate-300 font-bold mt-0.5 break-words">{slotDialog.detail}</div>}
            </div>
            <div>
              <label className="block text-[10px] sm:text-xs font-extrabold text-blue-400 uppercase mb-1">MOVER A OTRO DÍA</label>
              <div className="flex gap-2">
                <input type="date" value={moveDate} onChange={e => setMoveDate(e.target.value)}
                  className="flex-1 bg-slate-900 border border-slate-600 rounded px-2 py-2 text-white text-sm" />
                <button onClick={moveFromDialog} disabled={!moveDate || moveDate === slotDialog.date}
                  className="px-3 py-2 bg-slate-700 hover:bg-slate-600 disabled:opacity-40 text-white rounded-lg font-bold text-xs transition whitespace-nowrap"
                  title="Mover esta tarjeta al día elegido">→ MOVER</button>
              </div>
            </div>
            <div className="flex gap-3 pt-1">
              <button onClick={() => setSlotDialog(null)} className="flex-1 py-2 px-4 bg-slate-700 hover:bg-slate-600 text-white rounded-lg font-bold text-sm transition">
                Cerrar
              </button>
              <button onClick={deleteFromDialog} className="flex-1 py-2 px-4 bg-red-600 hover:bg-red-500 text-white rounded-lg font-black text-sm transition" title="Borrar esta tarjeta">
                🗑 BORRAR
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ═══ Aviso Modal ═══ */}
      {avisoModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3" onClick={() => setAvisoModal(null)}>
          <div className="bg-slate-800 border border-slate-600 rounded-xl p-4 sm:p-6 w-full max-w-sm space-y-4 shadow-2xl animate-[popIn_.18s_ease-out]" onClick={e => e.stopPropagation()}>
            <h3 className="text-white font-bold text-lg">Crear Aviso</h3>
            <div className="space-y-3">
              <div>
                <label className="block text-xs text-slate-400 font-bold mb-1">PROFESIONAL</label>
                <div className="text-white font-bold">{modalPro || selectedPro || <span className="text-slate-400 italic">Sin profesional (cierre de sede)</span>}
                  {modalPro && <button onClick={() => setModalPro("")} className="ml-2 text-[10px] text-amber-400 underline" title="Volver al selector global">usar selector global</button>}
                </div>
              </div>
              <div>
                <label className="block text-xs text-slate-400 font-bold mb-1">TURNO</label>
                <div className="text-white font-bold">{avisoModal.turn === "MANANA" ? "Mañana" : "Tarde"}</div>
              </div>
              <div>
                <label className="block text-xs text-slate-400 font-bold mb-1">FECHAS ({avisoDates.length}) — toca la ✕ para quitar</label>
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {avisoDates.map(d => (
                    <span key={d} className="inline-flex items-center gap-1 bg-slate-700 border border-slate-500 rounded-lg pl-2 pr-1 py-1 text-white text-xs font-bold">
                      {d}
                      {avisoDates.length > 1 && (
                        <button onClick={() => setAvisoDates(ds => ds.filter(x => x !== d))} className="text-red-300 hover:text-red-400 w-4 h-4 rounded-full bg-slate-600 text-[10px] leading-none">✕</button>
                      )}
                    </span>
                  ))}
                </div>
                <div className="flex gap-1.5 items-center flex-wrap">
                  <input type="date" value={avisoExtraDate} onChange={e => setAvisoExtraDate(e.target.value)}
                    className="bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-white text-xs" />
                  <button onClick={() => addExtraDate(avisoExtraDate)} disabled={!avisoExtraDate}
                    className="bg-[#2E5D3A] hover:bg-[#3a7a4c] disabled:opacity-40 text-white text-xs font-bold px-2.5 py-1.5 rounded-lg transition">+ Añadir</button>
                  <button onClick={() => {
                    const lastD = avisoDates[avisoDates.length - 1];
                    if (!lastD) return;
                    const nd = new Date(lastD + "T00:00:00"); nd.setDate(nd.getDate() + 1); addExtraDate(fmt(nd));
                  }} className="bg-slate-700 hover:bg-slate-600 text-white text-xs font-bold px-2.5 py-1.5 rounded-lg transition" title="Añadir el día siguiente">+1 día</button>
                  <button onClick={() => {
                    const lastD = avisoDates[avisoDates.length - 1];
                    if (!lastD) return;
                    const nd = new Date(lastD + "T00:00:00"); nd.setDate(nd.getDate() + 7); addExtraDate(fmt(nd));
                  }} className="bg-slate-700 hover:bg-slate-600 text-white text-xs font-bold px-2.5 py-1.5 rounded-lg transition" title="Añadir el mismo día de la semana próxima">+7 días</button>
                </div>
              </div>
              <div>
                <label className="block text-xs text-slate-400 font-bold mb-1">MOTIVO</label>
                <div className="grid grid-cols-2 gap-2">
                  {AVISO_REASONS.map(r => (
                    <button
                      key={r}
                      onClick={() => setAvisoReason(r)}
                      className={`py-2 px-3 rounded-lg font-bold text-xs transition border ${
                        avisoReason === r ? getAvisoColor(r) + " scale-105" : "bg-slate-700 text-slate-300 border-slate-600 hover:bg-slate-600"
                      }`}
                    >
                      {r}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="block text-xs text-slate-400 font-bold mb-1">NOTA (opcional)</label>
                <input value={avisoNote} onChange={e => setAvisoNote(e.target.value)} placeholder="p. ej. vuelve el lunes"
                  className="w-full bg-slate-900 border border-slate-600 rounded-lg px-3 py-2 text-white text-sm" />
              </div>
            </div>
            <div className="flex gap-3 pt-2">
              <button onClick={() => setAvisoModal(null)} className="flex-1 py-2 px-4 bg-slate-700 hover:bg-slate-600 text-white rounded-lg font-bold text-sm transition">
                Cancelar
              </button>
              <button onClick={confirmAviso} className="flex-1 py-2 px-4 bg-red-600 hover:bg-red-500 text-white rounded-lg font-bold text-sm transition">
                Confirmar{avisoDates.length > 1 ? ` (${avisoDates.length})` : ""}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
