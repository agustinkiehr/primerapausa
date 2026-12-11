import type { APIRoute } from 'astro';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { procesarPagoAprobado } from '../../lib/turnos';
import { avisarEquipo, fechaAR } from '../../lib/solicitud';
import { env } from '../../lib/env';

import { cargarContenido } from '../../lib/contenido';

export const prerender = false;

/**
 * Firma del aviso (x-signature). Solo se controla si está cargada MP_WEBHOOK_SECRET
 * (la "clave secreta" de Webhooks en el panel de Mercado Pago).
 */
function firmaValida(request: Request, dataId: string) {
  const secret = env('MP_WEBHOOK_SECRET');
  if (!secret) return true;
  const sig = request.headers.get('x-signature') ?? '';
  const reqId = request.headers.get('x-request-id') ?? '';
  const parts = Object.fromEntries(sig.split(',').map((p) => p.trim().split('=') as [string, string]));
  if (!parts.ts || !parts.v1) return false;
  const id = /^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId;
  const manifest = `${id ? `id:${id};` : ''}${reqId ? `request-id:${reqId};` : ''}ts:${parts.ts};`;
  const calc = createHmac('sha256', secret).update(manifest).digest('hex');
  const a = Buffer.from(calc);
  const b = Buffer.from(parts.v1);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Mercado Pago avisa cada pago. Consultamos el pago con nuestra credencial
// (así no dependemos de lo que diga el aviso) y, si está aprobado, confirmamos el turno.
export const POST: APIRoute = async ({ request, url }) => {
  await cargarContenido();
  let body: any = {};
  try { body = await request.json(); } catch {}
  const type = body.type ?? url.searchParams.get('type') ?? url.searchParams.get('topic');
  const id = String(url.searchParams.get('data.id') ?? body.data?.id ?? url.searchParams.get('id') ?? '');
  if (type !== 'payment' || !id) return new Response('ignored', { status: 200 });
  if (!firmaValida(request, id)) return new Response('firma inválida', { status: 401 });

  const res = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${env('MP_ACCESS_TOKEN')}` },
  });
  if (!res.ok) return new Response('payment lookup failed', { status: 500 });
  const pago = await res.json();
  if (pago.status !== 'approved' || !pago.external_reference) return new Response('ok', { status: 200 });

  try {
    const r = await procesarPagoAprobado(pago);
    if (r.resultado === 'recreado') {
      await avisarEquipo('Pago tardío: turno vuelto a crear', { Pago: pago.id, Turno: fechaAR(pago.metadata?.pp_inicio ?? Date.now()), Email: pago.metadata?.pp_email ?? pago.payer?.email }).catch(() => null);
    } else if (r.resultado === 'devuelto' || r.resultado === 'avisar') {
      await avisarEquipo(r.resultado === 'devuelto' ? 'Pago tardío devuelto (el turno ya estaba tomado)' : 'Pago tardío para revisar a mano', {
        Pago: pago.id,
        Monto: pago.transaction_amount,
        'Turno pedido': pago.metadata?.pp_inicio ? fechaAR(pago.metadata.pp_inicio) : '—',
        Email: pago.metadata?.pp_email ?? pago.payer?.email,
        Teléfono: pago.metadata?.pp_tel ?? '—',
      }).catch(() => null);
    }
  } catch (e) {
    console.error('No se pudo confirmar el turno pagado', pago.id, e);
    return new Response('error', { status: 500 }); // Mercado Pago reintenta
  }
  return new Response('ok', { status: 200 });
};
