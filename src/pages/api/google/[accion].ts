import type { APIRoute } from 'astro';
import { env } from '../../../lib/env';
import { gcal, googleConfigured, releaseExpiredHolds, evRange } from '../../../lib/google';
import { profesionales } from '../../../data/site';
import { cargarContenido, estadoPanel } from '../../../lib/contenido';
import { agendaDe, calendarIdOf, esDisponible, lunesDe, resolverCalendarios } from '../../../lib/agenda';

export const prerender = false;

// Rutas de administración para conectar Google Calendar.
//   /api/google/configurar?clave=ADMIN_KEY → guía paso a paso: qué falta y qué URI autorizar en Google
//   /api/google/conectar?clave=ADMIN_KEY   → pantalla de permiso de Google
//   /api/google/callback                   → muestra el refresh token para cargarlo en Vercel
//   /api/google/calendarios?clave=ADMIN_KEY → lista los calendarios (para copiar los IDs)
//   /api/google/crear-calendario?clave=ADMIN_KEY&nombre=… → crea un calendario de prueba
//   /api/google/horas?clave=ADMIN_KEY      → horas disponibles y reservadas por semana y profesional
//   /api/google/liberar?clave=ADMIN_KEY    → borra ya las reservas con pago vencido (también sirve para un cron)

// Calendario (agenda) + planilla del panel, solo lectura.
const SCOPE = 'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/spreadsheets.readonly';
const page = (title: string, body: string) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><body style="font-family:system-ui;max-width:640px;margin:40px auto;padding:0 16px;line-height:1.5;color:#1c1c18;background:#fcf9f3"><h1 style="color:#6b0003">${title}</h1>${body}</body>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  );

export const GET: APIRoute = async ({ params, url, request }) => {
  const adminKey = env('ADMIN_KEY')?.trim();
  const redirect = `${url.origin}/api/google/callback`;
  const cronSecret = env('CRON_SECRET');
  const esCron = Boolean(cronSecret) && request.headers.get('authorization') === `Bearer ${cronSecret}`;
  const autorizado = (Boolean(adminKey) && (url.searchParams.get('clave') ?? '').trim() === adminKey) || (esCron && params.accion === 'liberar');

  // Diagnóstico sin datos sensibles: solo nombres de variables y si coinciden.
  if (params.accion === 'estado') {
    const nombres = Object.keys(typeof process !== 'undefined' ? process.env : {}).filter((k) => /google|admin|gcal|clave|cliente|secreto|resend|solicitudes|mp_|vercel_automation/i.test(k));
    return Response.json({
      variables_encontradas: nombres,
      GOOGLE_CLIENT_ID: Boolean(env('GOOGLE_CLIENT_ID')),
      GOOGLE_CLIENT_SECRET: Boolean(env('GOOGLE_CLIENT_SECRET')),
      ADMIN_KEY: Boolean(adminKey),
      GOOGLE_REFRESH_TOKEN: Boolean(env('GOOGLE_REFRESH_TOKEN')),
      clave_del_link_coincide: url.searchParams.has('clave') ? autorizado : 'no se envió clave',
    }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const ok = (b: boolean) => (b ? '<span style="color:#1b7a3a">✔ cargada</span>' : '<span style="color:#b3261e">✘ falta</span>');
  const entorno = env('VERCEL_ENV') ?? 'local';
  const guia = async () => {
    const cid = Boolean(env('GOOGLE_CLIENT_ID'));
    const sec = Boolean(env('GOOGLE_CLIENT_SECRET'));
    const tok = Boolean(env('GOOGLE_REFRESH_TOKEN'));
    const filas = [
      ['ADMIN_KEY', true],
      ['GOOGLE_CLIENT_ID', cid],
      ['GOOGLE_CLIENT_SECRET', sec],
      ['GOOGLE_REFRESH_TOKEN', tok],
      ['MP_ACCESS_TOKEN', Boolean(env('MP_ACCESS_TOKEN'))],
      ['MP_WEBHOOK_SECRET (opcional)', Boolean(env('MP_WEBHOOK_SECRET'))],
      ['GCAL_ID_1 / GCAL_ID_2 (opcionales)', Boolean(env('GCAL_ID_1') || env('GCAL_ID_2'))],
    ]
      .map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;font-family:monospace">${k}</td><td>${String(k).includes('opcional') && !v ? '<span style="color:#7e544d">— no hace falta</span>' : ok(v as boolean)}</td></tr>`)
      .join('');
    const clave = encodeURIComponent(url.searchParams.get('clave') ?? '');
    const paso = !cid || !sec
      ? `<h2>Siguiente paso: cliente de Google</h2>
         <ol>
           <li>En Google Cloud Console → APIs y servicios → Credenciales, abrí el cliente OAuth de tipo "Aplicación web" que usa la web (o creá uno).</li>
           <li>En <strong>URI de redireccionamiento autorizados</strong> agregá exactamente:<br><code style="user-select:all">${redirect}</code></li>
           <li>Copiá el ID de cliente. Para el secreto, tocá "Agregar secreto" y copiá el nuevo (el viejo sigue funcionando para producción).</li>
           <li>En Vercel cargalos como <code>GOOGLE_CLIENT_ID</code> y <code>GOOGLE_CLIENT_SECRET</code>, solo en el entorno <strong>${entorno}</strong>, y hacé Redeploy.</li>
           <li>Volvé a abrir esta página.</li>
         </ol>`
      : !tok
        ? `<h2>Siguiente paso: conectar el calendario</h2>
           <p>Confirmá que en el cliente OAuth está autorizado este URI:<br><code style="user-select:all">${redirect}</code></p>
           <p><a href="/api/google/conectar?clave=${clave}" style="display:inline-block;background:#6b0003;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Conectar con Google</a></p>
           <p style="color:#7e544d">Elegí la cuenta de Google de Primera Pausa. Al final te muestra el token para copiar.</p>`
        : await conectado(clave);
    return page('Configurar la agenda', `<p>Entorno: <strong>${entorno}</strong> · ${url.host}</p><table style="font-size:14px">${filas}</table>${paso}`);
  };

  async function panel(clave: string) {
    await cargarContenido(true);
    if (!estadoPanel.configurado) return `<h2>Panel de edición</h2><p>Sin planilla: cargá <code>PANEL_SHEET_ID</code> en Vercel. Mientras tanto se usan los valores de site.ts.</p>`;
    if (estadoPanel.error) {
      const permiso = /403|insufficient|PERMISSION/i.test(estadoPanel.error);
      return `<h2>Panel de edición</h2><p style="color:#b3261e">✘ No se pudo leer la planilla.</p><p>${permiso ? `La cuenta conectada no tiene permiso para leerla. Compartila con ${'la cuenta conectada'} o volvé a <a href="/api/google/conectar?clave=${clave}">conectar con Google</a> (el permiso de planillas se agregó después).` : estadoPanel.error}</p>`;
    }
    const av = estadoPanel.avisos.length ? `<ul style="color:#b3261e">${estadoPanel.avisos.map((a) => `<li>${a}</li>`).join('')}</ul>` : '<p>Sin errores en la planilla.</p>';
    return `<h2>Panel de edición</h2><p><span style="color:#1b7a3a">✔ Planilla leída</span>. Los cambios se ven en la web en unos 5 minutos.</p>${av}`;
  }

  async function conectado(clave: string) {
    try {
      await resolverCalendarios(true);
      const yo = await gcal('/calendars/primary');
      const filas = profesionales
        .map((p) => {
          const id = calendarIdOf(p);
          const fuente = env(p.calendarEnv)?.trim() ? `fijado con ${p.calendarEnv}` : 'encontrado por nombre';
          const estado = id
            ? `<span style="color:#1b7a3a">✔ ${fuente}</span>`
            : `<span style="color:#b3261e">✘ no hay un calendario llamado “${p.calendario}”</span> · <a href="/api/google/crear-calendario?clave=${clave}&pro=${p.id}">Crearlo</a>`;
          return `<tr><td style="padding:6px 16px 6px 0">${p.nombre}</td><td style="padding:6px 16px 6px 0">${p.calendario}</td><td>${estado}</td></tr>`;
        })
        .join('');
      return `<h2>Google está conectado</h2>
        <p>Cuenta conectada: <strong>${yo.id}</strong></p>
        <table style="font-size:14px;border-collapse:collapse"><tr style="text-align:left"><th>Profesional</th><th>Calendario</th><th>Estado</th></tr>${filas}</table>
        <p style="color:#7e544d">Cada calendario tiene que estar en esta cuenta o compartido con ella con permiso para "Hacer cambios en eventos".</p>
        ${await panel(clave)}
        <p><a href="/api/google/horas?clave=${clave}">Horas por semana</a> · <a href="/api/google/calendarios?clave=${clave}">Ver todos los calendarios</a></p>`;
    } catch (e) {
      return `<h2>No se pudo leer Google</h2><p>${String((e as Error).message).slice(0, 300)}</p>
        <p>Si el token venció, volvé a <a href="/api/google/conectar?clave=${clave}">conectar con Google</a> y cargá el token nuevo.</p>`;
    }
  }

  if (params.accion === 'configurar') {
    if (!autorizado) return new Response('No autorizado', { status: 401 });
    return guia();
  }

  if (params.accion === 'conectar') {
    if (!autorizado) return new Response('No autorizado', { status: 401 });
    if (!env('GOOGLE_CLIENT_ID') || !env('GOOGLE_CLIENT_SECRET')) return guia();
    const q = new URLSearchParams({
      client_id: env('GOOGLE_CLIENT_ID') ?? '',
      redirect_uri: redirect,
      response_type: 'code',
      scope: SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state: adminKey!,
    });
    return Response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${q}`, 302);
  }

  if (params.accion === 'callback') {
    if (!adminKey || url.searchParams.get('state') !== adminKey) return new Response('No autorizado', { status: 401 });
    const code = url.searchParams.get('code');
    if (!code) return page('Conexión cancelada', '<p>No se recibió autorización de Google.</p>');
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: env('GOOGLE_CLIENT_ID')!, client_secret: env('GOOGLE_CLIENT_SECRET')!, redirect_uri: redirect, grant_type: 'authorization_code' }),
    });
    const j = await res.json();
    if (!j.refresh_token) return page('No se pudo conectar', `<p>Google no devolvió el token. Detalle: ${String(j.error_description ?? j.error ?? 'desconocido')}</p>`);
    return page(
      'Google Calendar conectado',
      `<p>Copiá este valor y cargalo en Vercel como variable <strong>GOOGLE_REFRESH_TOKEN</strong>, solo en el entorno <strong>${entorno}</strong>. Después hacé un Redeploy y abrí <code>/api/google/configurar?clave=…</code> para seguir.</p>
       <textarea readonly style="width:100%;height:110px;font-family:monospace;padding:8px" onclick="this.select()">${j.refresh_token}</textarea>
       <p style="color:#7e544d">No compartas este valor: da acceso a la agenda conectada.</p>`,
    );
  }

  if (!autorizado) return new Response('No autorizado', { status: 401 });
  if (!googleConfigured()) return guia();

  if (params.accion === 'calendarios') {
    const j = await gcal('/users/me/calendarList');
    const rows = (j.items ?? []).map((c: any) => `<tr><td style="padding:6px 12px 6px 0">${c.summary}</td><td style="font-family:monospace;font-size:12px">${c.primary ? 'primary' : c.id}</td></tr>`).join('');
    return page('Calendarios', `<p>La web encuentra solos los calendarios que se llaman como en site.ts. Si preferís fijarlos a mano, usá el ID en GCAL_ID_1 / GCAL_ID_2.</p><table>${rows}</table>`);
  }

  if (params.accion === 'crear-calendario') {
    const pro = profesionales.find((p) => p.id === url.searchParams.get('pro'));
    const nombre = pro?.calendario || url.searchParams.get('nombre') || 'Primera Pausa · prueba';
    await resolverCalendarios(true);
    if (pro && calendarIdOf(pro)) return page('Ya existe', `<p>${pro.nombre} ya tiene su calendario.</p><p><a href="/api/google/configurar?clave=${encodeURIComponent(url.searchParams.get('clave') ?? '')}">Volver</a></p>`);
    const c = await gcal('/calendars', { method: 'POST', body: JSON.stringify({ summary: nombre, timeZone: 'America/Argentina/Buenos_Aires' }) });
    return page('Calendario creado', `<p>${c.summary}</p><p>ID: <code>${c.id}</code></p><p>Compartilo con la profesional (Configuración del calendario → Compartir con personas → "Hacer cambios en eventos") y cargá su horario con bloques "Disponible".</p><p><a href="/api/google/configurar?clave=${encodeURIComponent(url.searchParams.get('clave') ?? '')}">Volver</a></p>`);
  }

  if (params.accion === 'liberar') {
    await resolverCalendarios();
    const ids = [...new Set(profesionales.map(calendarIdOf).filter(Boolean))];
    const borrados = await Promise.all(ids.map((id) => releaseExpiredHolds(id).catch(() => 0)));
    return Response.json({ liberados: borrados.reduce((a, b) => a + b, 0) }, { headers: { 'Cache-Control': 'no-store' } });
  }

  if (params.accion === 'horas') {
    const SEM = 7 * 24 * 3600_000;
    const h = (ms: number) => (ms / 3600_000).toLocaleString('es-AR', { maximumFractionDigits: 1 });
    const fmt = (t: number) => new Date(t).toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', day: 'numeric', month: 'short' });
    const semanas = [0, 1, 2].map((i) => lunesDe(Date.now()) + i * SEM);
    let rows = '';
    for (const p of profesionales) {
      for (const ini of semanas) {
        const fin = ini + SEM;
        const { bloques, eventos } = await agendaDe(p, ini, fin);
        const recorte = (s: number, e: number) => Math.max(0, Math.min(e, fin) - Math.max(s, ini));
        const disp = bloques.reduce((a, b) => a + recorte(b.start, b.end), 0);
        let conf = 0, pend = 0;
        for (const ev of eventos) {
          const est = ev.extendedProperties?.private?.pp_estado;
          const r = evRange(ev);
          if (!r || esDisponible(ev) || ev.status === 'cancelled') continue;
          if (est === 'confirmado') conf += recorte(r.start, r.end);
          else if (est === 'reservado') pend += recorte(r.start, r.end);
        }
        const alerta = disp === 0 ? ' style="color:#b3261e;font-weight:bold"' : '';
        rows += `<tr><td style="padding:6px 12px 6px 0">${p.nombre}</td><td style="padding:6px 12px 6px 0">${fmt(ini)} al ${fmt(fin - 1)}</td><td${alerta} style="padding:6px 12px 6px 0">${h(disp)} h</td><td style="padding:6px 12px 6px 0">${h(conf)} h</td><td style="padding:6px 0">${h(pend)} h</td></tr>`;
      }
    }
    return page(
      'Horas por semana',
      `<p>Horas cargadas como "Disponible" en el calendario de cada profesional y horas ya reservadas.</p>
       <table style="border-collapse:collapse;font-size:14px"><tr style="text-align:left"><th>Profesional</th><th>Semana</th><th>Disponibles</th><th>Confirmadas</th><th>Pago pendiente</th></tr>${rows}</table>`,
    );
  }

  return new Response('Not found', { status: 404 });
};
