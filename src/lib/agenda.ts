import { agenda, profesionales, modalidades } from '../data/site';
import { env } from './env';
import { freeBusy, releaseExpiredHolds, googleConfigured, listEvents, evRange, gcal, type Busy, type GEvent } from './google';

// Argentina no tiene horario de verano: UTC-3 fijo.
const OFFSET = '-03:00';
const AR_MS = -3 * 3600_000;
const H = 3600_000;
const M = 60_000;

export type Pro = (typeof profesionales)[number];

/** Calendario de Primera Pausa de cada profesional (bloques "Disponible" + turnos). */
export const calendarIdOf = (p: Pro) => env(p.calendarEnv) || 'primary';
/** Calendario personal compartido como "libre/ocupado" (opcional). */
const personalIdOf = (p: Pro) => (p.busyEnv ? env(p.busyEnv)?.trim() : '') || '';

const pad = (n: number) => String(n).padStart(2, '0');
/** Fecha local de Argentina (YYYY-MM-DD) y día de semana de un instante. */
export const arDate = (t: number) => {
  const d = new Date(t + AR_MS);
  return { iso: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`, dow: d.getUTCDay() };
};

export type Slot = { start: string; profesionalId: string };

export const reservaMinDe = (tipo: string) => (tipo === 'prioritaria' ? agenda.reservaPrioritariaMin : agenda.reservaMin);

export function ventana(tipo: string) {
  const now = Date.now();
  if (tipo === 'prioritaria') return { from: now + agenda.prioritaria.desdeHoras * H, to: now + agenda.prioritaria.hastaHoras * H };
  return { from: now + agenda.programada.desdeHoras * H, to: now + agenda.programada.hastaDias * 24 * H };
}

/** Un evento cuyo título empieza con "Disponible" marca horario reservable. */
export const esDisponible = (e: GEvent) =>
  (e.summary ?? '').trim().toLowerCase().startsWith(agenda.etiquetaDisponible.toLowerCase());

/** Una reserva con pago pendiente ya vencida no ocupa lugar aunque todavía no se haya borrado. */
const ocupa = (e: GEvent, now: number) => {
  const p = e.extendedProperties?.private;
  if (p?.pp_estado === 'reservado') return Number(p.pp_vence || 0) > now;
  return true;
};

/** Une bloques que se pisan o se tocan (ej. 14–16 y 16–20 → 14–20). */
function unir(bloques: Busy[]) {
  const s = [...bloques].sort((a, b) => a.start - b.start);
  const out: Busy[] = [];
  for (const b of s) {
    const last = out[out.length - 1];
    if (last && b.start <= last.end) last.end = Math.max(last.end, b.end);
    else out.push({ start: b.start, end: b.end });
  }
  return out;
}

/** Horario fijo de site.ts: solo se usa como muestra cuando Google no está conectado. */
function bloquesFijos(p: Pro, from: number, to: number) {
  const out: Busy[] = [];
  for (let t = from - 24 * H; t <= to + 24 * H; t += 24 * H) {
    const { iso, dow } = arDate(t);
    for (const [ini, fin] of p.horarios[dow] ?? []) {
      out.push({ start: Date.parse(`${iso}T${ini}:00${OFFSET}`), end: Date.parse(`${iso}T${fin}:00${OFFSET}`) });
    }
  }
  return out;
}

/** Bloques reservables y horarios ocupados de una profesional entre dos instantes. */
export async function agendaDe(p: Pro, from: number, to: number) {
  if (!googleConfigured()) return { bloques: unir(bloquesFijos(p, from, to)), ocupado: [] as Busy[], eventos: [] as GEvent[] };
  const cal = calendarIdOf(p);
  await releaseExpiredHolds(cal).catch(() => null);
  const personal = personalIdOf(p);
  const [eventos, ocupadoPersonal] = await Promise.all([
    listEvents(cal, new Date(from), new Date(to)),
    personal
      ? freeBusy([personal], new Date(from), new Date(to)).then((r) => r[personal] ?? []).catch(() => [] as Busy[])
      : Promise.resolve([] as Busy[]),
  ]);
  const now = Date.now();
  const bloques: Busy[] = [];
  const ocupado: Busy[] = [...ocupadoPersonal];
  for (const e of eventos) {
    if (e.status === 'cancelled') continue;
    const r = evRange(e);
    if (!r) continue;
    if (esDisponible(e)) bloques.push(r);
    else if (e.transparency !== 'transparent' && ocupa(e, now)) ocupado.push(r);
  }
  return { bloques: unir(bloques), ocupado, eventos };
}

const pisa = (s: number, e: number, busy: Busy[], excluir?: string) =>
  busy.some((b) => (!excluir || b.id !== excluir) && s < b.end + agenda.margenMin * M && e + agenda.margenMin * M > b.start);

/** Turnos libres por profesional para una modalidad y tipo de consulta. */
export async function disponibilidad(modalidadId: string, tipo: string, soloProfesional?: string) {
  const mod = modalidades.find((m) => m.id === modalidadId) ?? modalidades[1];
  const dur = mod.minutos * M;
  const { from, to } = ventana(tipo);
  const pros = profesionales.filter((p) => !soloProfesional || p.id === soloProfesional);
  const agendas = await Promise.all(pros.map((p) => agendaDe(p, from - 12 * H, to + 12 * H)));

  const slots: Slot[] = [];
  pros.forEach((p, i) => {
    const { bloques, ocupado } = agendas[i];
    for (const b of bloques) {
      for (let s = b.start; s + dur <= b.end; s += agenda.pasoMin * M) {
        if (s < from || s > to) continue;
        if (pisa(s, s + dur, ocupado)) continue;
        slots.push({ start: new Date(s).toISOString(), profesionalId: p.id });
      }
    }
  });
  slots.sort((a, b) => a.start.localeCompare(b.start));
  return { modalidad: mod, slots };
}

/** Verifica que un turno puntual siga libre justo antes de reservarlo. excluir = evento propio a ignorar. */
export async function sigueLibre(profesionalId: string, startIso: string, minutos: number, excluir?: string) {
  const p = profesionales.find((x) => x.id === profesionalId);
  if (!p) return false;
  const s = Date.parse(startIso);
  const e = s + minutos * M;
  if (Number.isNaN(s)) return false;
  const { bloques, ocupado } = await agendaDe(p, s - 12 * H, e + 12 * H);
  if (!bloques.some((b) => s >= b.start && e <= b.end)) return false;
  return !pisa(s, e, ocupado, excluir);
}

/**
 * Después de crear una reserva: si otra que se pisa con esta se creó antes
 * (dos personas en el mismo segundo), esta pierde y se borra.
 */
export async function ganaElTurno(calendarId: string, eventId: string, startIso: string, minutos: number) {
  const s = Date.parse(startIso);
  const e = s + minutos * M;
  const margen = agenda.margenMin * M;
  const eventos = await listEvents(calendarId, new Date(s - margen - H), new Date(e + margen + H));
  const propio = eventos.find((x) => x.id === eventId);
  if (!propio) return false;
  const now = Date.now();
  const creado = (x: GEvent) => Date.parse(x.created ?? '') || 0;
  const rivales = eventos.filter((x) => {
    if (x.id === eventId || x.status === 'cancelled' || esDisponible(x) || x.transparency === 'transparent' || !ocupa(x, now)) return false;
    const r = evRange(x);
    return r && s < r.end + margen && e + margen > r.start;
  });
  const pierde = rivales.some((x) => creado(x) < creado(propio) || (creado(x) === creado(propio) && x.id < eventId));
  if (pierde) {
    await gcal(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { method: 'DELETE' }).catch(() => null);
    return false;
  }
  return true;
}

/** Lunes 00:00 (hora de Argentina) de la semana de un instante. */
export function lunesDe(t: number) {
  const { iso, dow } = arDate(t);
  const lunes = Date.parse(`${iso}T00:00:00${OFFSET}`) - ((dow + 6) % 7) * 24 * H;
  return lunes;
}
