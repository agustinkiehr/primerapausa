import { agenda, modalidades, profesionales } from '../data/site';
import { gcal, googleConfigured, GoogleError, evRange, type GEvent } from './google';
import { calendarIdOf, ganaElTurno, reservaMinDe, resolverCalendarios, sigueLibre } from './agenda';
import { env } from './env';

const enc = encodeURIComponent;
const TZ = 'America/Argentina/Buenos_Aires';
export const mpConfigured = () => Boolean(env('MP_ACCESS_TOKEN'));

export type Datos = { nombre: string; email: string; telefono: string; modalidad: string; tipo: string };

/** El turno se ocupó entre que la persona lo eligió y lo reservó. */
export class TurnoOcupado extends Error {}

function eventoBase(d: Datos, inicio: string) {
  const mod = modalidades.find((m) => m.id === d.modalidad)!;
  const start = new Date(inicio);
  const end = new Date(start.getTime() + mod.minutos * 60_000);
  return {
    start: { dateTime: start.toISOString(), timeZone: TZ },
    end: { dateTime: end.toISOString(), timeZone: TZ },
    // Sin motivo de consulta: el calendario no guarda datos de salud.
    description: `${mod.name} (${mod.minutos} min)\nTipo: ${d.tipo === 'prioritaria' ? 'prioritaria' : 'programada'}\nTeléfono: ${d.telefono}\nReserva hecha desde primerapausa`,
  };
}

/**
 * Crea el turno. Con Mercado Pago: queda "reservado" hasta que vence la retención.
 * Sin Mercado Pago (o si ya está pagado): se confirma en el momento.
 */
export async function crearTurno(d: Datos, profesionalId: string, inicio: string, opts: { pagoId?: string } = {}) {
  const p = profesionales.find((x) => x.id === profesionalId)!;
  const mod = modalidades.find((m) => m.id === d.modalidad)!;
  await resolverCalendarios();
  const cal = calendarIdOf(p);
  if (!cal) throw new Error(`Sin calendario para ${p.id}`);
  const vence = Date.now() + reservaMinDe(d.tipo) * 60_000;
  const pendiente = mpConfigured() && !opts.pagoId;
  const ev = await gcal(`/calendars/${enc(cal)}/events`, {
    method: 'POST',
    body: JSON.stringify({
      ...eventoBase(d, inicio),
      summary: pendiente ? `Primera Pausa · Reservado (pago pendiente)` : `Primera Pausa · Consulta · ${d.nombre}`,
      colorId: pendiente ? '8' : '11',
      extendedProperties: {
        private: {
          pp_estado: pendiente ? 'reservado' : 'confirmado',
          pp_vence: pendiente ? String(vence) : '',
          pp_email: d.email,
          pp_nombre: d.nombre.slice(0, 80),
          pp_modalidad: d.modalidad,
          pp_tipo: d.tipo,
          pp_tel: d.telefono.slice(0, 40),
          ...(opts.pagoId ? { pp_pago: String(opts.pagoId) } : {}),
        },
      },
    }),
  });
  // Dos personas en el mismo turno al mismo tiempo: gana la primera.
  if (!(await ganaElTurno(cal, ev.id, inicio, mod.minutos))) throw new TurnoOcupado();
  if (!pendiente) return { calendarId: cal, eventId: ev.id as string, vence, ...(await confirmarTurno(cal, ev.id)) };
  return { calendarId: cal, eventId: ev.id as string, vence, estado: 'reservado' as const };
}

/** Pasa el turno a confirmado: agrega Meet e invita a la persona. Si ya estaba confirmado, no repite nada. */
export async function confirmarTurno(calendarId: string, eventId: string, pagoId?: string) {
  const ev: GEvent = await gcal(`/calendars/${enc(calendarId)}/events/${enc(eventId)}`);
  if (ev.status === 'cancelled') throw new GoogleError(410, 'El turno ya no existe');
  const priv = ev.extendedProperties?.private ?? {};
  if (priv.pp_estado === 'confirmado' && ev.hangoutLink) return { estado: 'confirmado' as const, meet: ev.hangoutLink as string };
  const upd = await gcal(`/calendars/${enc(calendarId)}/events/${enc(eventId)}?conferenceDataVersion=1&sendUpdates=all`, {
    method: 'PATCH',
    body: JSON.stringify({
      summary: `Primera Pausa · Consulta · ${priv.pp_nombre ?? ''}`.trim(),
      colorId: '11',
      attendees: priv.pp_email ? [{ email: priv.pp_email, displayName: priv.pp_nombre }] : [],
      conferenceData: { createRequest: { requestId: `pp-${eventId}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
      extendedProperties: { private: { ...priv, pp_estado: 'confirmado', pp_vence: '', ...(pagoId ? { pp_pago: String(pagoId) } : {}) } },
    }),
  });
  return { estado: 'confirmado' as const, meet: (upd.hangoutLink as string) || undefined };
}

/** Busca un turno ya creado para un pago (para no duplicarlo si Mercado Pago avisa dos veces). */
export async function turnoDelPago(calendarId: string, pagoId: string) {
  const q = new URLSearchParams({ privateExtendedProperty: `pp_pago=${pagoId}`, singleEvents: 'true', maxResults: '5' });
  const j = await gcal(`/calendars/${enc(calendarId)}/events?${q}`);
  return ((j.items ?? []) as GEvent[]).find((e) => e.status !== 'cancelled');
}

/** Dirección de avisos de Mercado Pago. En las vistas previas protegidas de Vercel agrega el pase de automatización. */
function notificationUrl(origin: string) {
  const bypass = env('VERCEL_AUTOMATION_BYPASS_SECRET');
  return `${origin}/api/mp-webhook${bypass ? `?x-vercel-protection-bypass=${enc(bypass)}` : ''}`;
}

/** Preferencia de Checkout Pro de Mercado Pago para un turno reservado. */
export async function crearPago(
  origin: string,
  d: Datos,
  turno: { calendarId: string; eventId: string; vence: number },
  extra: { profesionalId: string; inicio: string },
) {
  const mod = modalidades.find((m) => m.id === d.modalidad)!;
  const res = await fetch('https://api.mercadopago.com/checkout/preferences', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env('MP_ACCESS_TOKEN')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      items: [{ id: mod.id, title: `Primera Pausa · ${mod.name} (${mod.minutos} min)`, quantity: 1, unit_price: mod.price, currency_id: 'ARS' }],
      payer: { email: d.email, name: d.nombre },
      external_reference: `${turno.calendarId}::${turno.eventId}`,
      // Datos para volver a crear el turno si el pago llega después de que venció la retención.
      metadata: {
        pp_inicio: extra.inicio,
        pp_profesional: extra.profesionalId,
        pp_nombre: d.nombre.slice(0, 80),
        pp_email: d.email,
        pp_tel: d.telefono.slice(0, 40),
        pp_modalidad: d.modalidad,
        pp_tipo: d.tipo,
      },
      notification_url: notificationUrl(origin),
      back_urls: { success: `${origin}/gracias?reserva=ok&inicio=${enc(extra.inicio)}&m=${mod.id}&v=${mod.price}`, pending: `${origin}/gracias?reserva=pendiente`, failure: `${origin}/solicitar?pago=error` },
      auto_return: 'approved',
      // El pago solo puede quedar aprobado o rechazado (sin "pendiente").
      binary_mode: true,
      // Sin efectivo (Rapipago, Pago Fácil) ni cajero: no se acreditan dentro de la retención.
      payment_methods: { excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }] },
      // El link de pago vence junto con la retención del turno.
      expires: true,
      expiration_date_from: new Date(Date.now() - 60_000).toISOString(),
      expiration_date_to: new Date(turno.vence).toISOString(),
      statement_descriptor: 'PRIMERA PAUSA',
    }),
  });
  if (!res.ok) throw new Error(`Mercado Pago ${res.status}: ${await res.text()}`);
  const j = await res.json();
  return j.init_point as string;
}

/** Devuelve un pago completo. La clave evita devolverlo dos veces si se reintenta. */
export async function devolverPago(pagoId: string) {
  const res = await fetch(`https://api.mercadopago.com/v1/payments/${enc(pagoId)}/refunds`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env('MP_ACCESS_TOKEN')}`, 'Content-Type': 'application/json', 'X-Idempotency-Key': `pp-refund-${pagoId}` },
    body: '{}',
  });
  if (!res.ok) throw new Error(`Devolución Mercado Pago ${res.status}: ${await res.text()}`);
  return res.json();
}

/**
 * Pago aprobado cuyo turno retenido ya no existe (venció antes de que se acreditara).
 * Si el horario sigue libre, se vuelve a crear confirmado. Si no, se devuelve o se avisa.
 */
export async function resolverPagoTardio(pago: any, calendarId: string) {
  const m = pago.metadata ?? {};
  const pagoId = String(pago.id);
  const previo = await turnoDelPago(calendarId, pagoId);
  if (previo) return { resultado: 'confirmado' as const, ...(await confirmarTurno(calendarId, previo.id, pagoId)) };

  const mod = modalidades.find((x) => x.id === m.pp_modalidad);
  if (m.pp_inicio && m.pp_profesional && mod && (await sigueLibre(m.pp_profesional, m.pp_inicio, mod.minutos))) {
    try {
      const d: Datos = { nombre: m.pp_nombre ?? '', email: m.pp_email ?? pago.payer?.email ?? '', telefono: m.pp_tel ?? '', modalidad: mod.id, tipo: m.pp_tipo ?? 'programada' };
      const t = await crearTurno(d, m.pp_profesional, m.pp_inicio, { pagoId });
      return { resultado: 'recreado' as const, ...t };
    } catch (e) {
      if (!(e instanceof TurnoOcupado)) throw e;
    }
  }
  if (agenda.pagoTardio === 'devolver') {
    await devolverPago(pagoId);
    return { resultado: 'devuelto' as const };
  }
  return { resultado: 'avisar' as const };
}

/**
 * Mercado Pago aprobó un pago: confirma el turno retenido.
 * Si la retención ya venció, solo lo confirma si nadie más tomó ese horario;
 * si no, pasa a resolverPagoTardio (recrear, devolver o avisar).
 */
export async function procesarPagoAprobado(pago: any) {
  const [calendarId, eventId] = String(pago.external_reference ?? '').split('::');
  if (!calendarId || !eventId) return { resultado: 'avisar' as const };
  const pagoId = String(pago.id);
  let ev: GEvent | null = null;
  try {
    ev = await gcal(`/calendars/${enc(calendarId)}/events/${enc(eventId)}`);
  } catch (e) {
    if (!(e instanceof GoogleError && (e.status === 404 || e.status === 410))) throw e;
  }
  if (ev && ev.status !== 'cancelled') {
    const priv = ev.extendedProperties?.private ?? {};
    const vencido = priv.pp_estado === 'reservado' && Number(priv.pp_vence || 0) < Date.now();
    if (!vencido) return { resultado: 'confirmado' as const, ...(await confirmarTurno(calendarId, eventId, pagoId)) };
    await resolverCalendarios();
    const proId = pago.metadata?.pp_profesional ?? profesionales.find((x) => calendarIdOf(x) === calendarId)?.id;
    const mod = modalidades.find((m) => m.id === priv.pp_modalidad);
    const r = evRange(ev);
    if (proId && mod && r && (await sigueLibre(proId, new Date(r.start).toISOString(), mod.minutos, eventId))) {
      return { resultado: 'confirmado' as const, ...(await confirmarTurno(calendarId, eventId, pagoId)) };
    }
    await gcal(`/calendars/${enc(calendarId)}/events/${enc(eventId)}`, { method: 'DELETE' }).catch(() => null);
  }
  return resolverPagoTardio(pago, calendarId);
}

export { googleConfigured };
