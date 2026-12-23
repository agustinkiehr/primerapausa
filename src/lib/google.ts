import { env } from './env';

// Google Calendar vía OAuth (una cuenta conectada con un refresh token).
// Variables: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN

const API = 'https://www.googleapis.com/calendar/v3';
let cached: { token: string; exp: number } | null = null;

export class GoogleError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const googleConfigured = () =>
  Boolean(env('GOOGLE_CLIENT_ID') && env('GOOGLE_CLIENT_SECRET') && env('GOOGLE_REFRESH_TOKEN'));

async function accessToken() {
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env('GOOGLE_CLIENT_ID')!,
      client_secret: env('GOOGLE_CLIENT_SECRET')!,
      refresh_token: env('GOOGLE_REFRESH_TOKEN')!,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new Error(`Google token ${res.status}: ${await res.text()}`);
  const j = await res.json();
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return cached.token;
}

/** Llamada autenticada a cualquier API de Google con la cuenta conectada. */
export async function gapi(url: string, init: RequestInit = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  if (!res.ok) throw new GoogleError(res.status, `Google ${res.status}: ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

export async function gcal(path: string, init: RequestInit = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  if (!res.ok) throw new GoogleError(res.status, `Google Calendar ${res.status}: ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

/** Intervalo ocupado o disponible, en milisegundos. id = evento de origen, si lo hay. */
export type Busy = { start: number; end: number; id?: string };

export type GEvent = {
  id: string;
  summary?: string;
  status?: string;
  transparency?: string;
  created?: string;
  start: { dateTime?: string; date?: string };
  end: { dateTime?: string; date?: string };
  extendedProperties?: { private?: Record<string, string> };
  hangoutLink?: string;
};

/** Inicio y fin de un evento. Los de día completo se toman en hora de Argentina. */
export function evRange(e: GEvent): Busy | null {
  const p = (x: { dateTime?: string; date?: string }) =>
    x?.dateTime ? Date.parse(x.dateTime) : x?.date ? Date.parse(`${x.date}T00:00:00-03:00`) : NaN;
  const start = p(e.start);
  const end = p(e.end);
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return { start, end, id: e.id };
}

/** Eventos de un calendario entre dos fechas, con las repeticiones ya expandidas. */
export async function listEvents(calendarId: string, timeMin: Date, timeMax: Date, extra: Record<string, string> = {}) {
  const out: GEvent[] = [];
  let pageToken: string | undefined;
  do {
    const q = new URLSearchParams({
      timeMin: timeMin.toISOString(),
      timeMax: timeMax.toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '250',
      ...extra,
    });
    if (pageToken) q.set('pageToken', pageToken);
    const j = await gcal(`/calendars/${encodeURIComponent(calendarId)}/events?${q}`);
    out.push(...(j.items ?? []));
    pageToken = j.nextPageToken;
  } while (pageToken);
  return out;
}

export async function freeBusy(calendarIds: string[], timeMin: Date, timeMax: Date) {
  const j = await gcal('/freeBusy', {
    method: 'POST',
    body: JSON.stringify({ timeMin: timeMin.toISOString(), timeMax: timeMax.toISOString(), items: calendarIds.map((id) => ({ id })) }),
  });
  const out: Record<string, Busy[]> = {};
  for (const id of calendarIds) {
    out[id] = (j.calendars?.[id]?.busy ?? []).map((b: any) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
  }
  return out;
}

/** Borra los turnos guardados para pago cuyo tiempo venció. Devuelve cuántos borró. */
export async function releaseExpiredHolds(calendarId: string) {
  const q = new URLSearchParams({ privateExtendedProperty: 'pp_estado=reservado', singleEvents: 'true', maxResults: '250' });
  const j = await gcal(`/calendars/${encodeURIComponent(calendarId)}/events?${q}`);
  const now = Date.now();
  const vencidos = (j.items ?? []).filter((e: any) => Number(e.extendedProperties?.private?.pp_vence ?? 0) < now);
  await Promise.all(
    vencidos.map((e: any) => gcal(`/calendars/${encodeURIComponent(calendarId)}/events/${e.id}`, { method: 'DELETE' }).catch(() => null)),
  );
  return vencidos.length as number;
}
