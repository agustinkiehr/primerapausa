// Panel de edición: precios, modalidades, preguntas frecuentes y algunos textos
// se leen de una planilla de Google (variable PANEL_SHEET_ID) con la cuenta conectada.
// Si la planilla no está, no se puede leer o un valor no es válido, se usa lo de site.ts.
// Los cambios aparecen en la web en unos 5 minutos.
import { modalidades, faq } from '../data/site';
import { env } from './env';
import { gapi, googleConfigured } from './google';

const DEF_MOD = structuredClone(modalidades);
const DEF_FAQ = structuredClone(faq);

export const textosBase = {
  hero_badge: 'No necesariamente hacer terapia.',
  hero_lead:
    'Orientación psicológica focalizada en sesión única. Claridad, contención reflexiva y herramientas concretas para momentos de encrucijada.',
};
export type ClaveTexto = keyof typeof textosBase;
export const textos: Record<ClaveTexto, string> = { ...textosBase };

export const estadoPanel = {
  configurado: false,
  leido: null as null | number,
  error: '' as string,
  avisos: [] as string[],
};

let cache = 0;
const TTL = 5 * 60_000;

const precio = (x: string) => {
  const n = Number(String(x ?? '').replace(/[^\d]/g, ''));
  return n >= 1000 && n <= 10_000_000 ? n : null;
};
const minutos = (x: string) => {
  const n = Number(String(x ?? '').replace(/[^\d]/g, ''));
  return n >= 15 && n <= 240 && n % 15 === 0 ? n : null;
};
const txt = (x: unknown, max = 2000) => {
  const t = String(x ?? '').trim();
  return t && t.length <= max ? t : null;
};

function volverAlBase() {
  modalidades.forEach((m, i) => Object.assign(m, structuredClone(DEF_MOD[i])));
  faq.splice(0, faq.length, ...structuredClone(DEF_FAQ));
  Object.assign(textos, textosBase);
}

/** Lee la planilla (con caché de 5 minutos) y actualiza modalidades, faq y textos. */
export async function cargarContenido(forzar = false) {
  const id = env('PANEL_SHEET_ID')?.trim();
  estadoPanel.configurado = Boolean(id);
  if (!id || !googleConfigured()) return;
  if (!forzar && Date.now() - cache < TTL) return;
  cache = Date.now();
  try {
    const q = new URLSearchParams();
    ['Modalidades!A1:F30', 'Preguntas!A1:B80', 'Textos!A1:B40'].forEach((r) => q.append('ranges', r));
    const j = await gapi(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values:batchGet?${q}`);
    const [mods, preg, tex] = (j.valueRanges ?? []).map((v: any) => (v.values ?? []) as string[][]);
    volverAlBase();
    const avisos: string[] = [];

    // Modalidades: id | nombre | duración (texto) | minutos | precio | descripción
    for (const row of (mods ?? []).slice(1)) {
      const m = modalidades.find((x) => x.id === String(row[0] ?? '').trim());
      if (!m) { if (row[0]) avisos.push(`Modalidades: "${row[0]}" no existe (los id no se cambian).`); continue; }
      const nombre = txt(row[1], 60), dur = txt(row[2], 40), min = minutos(row[3]), pre = precio(row[4]), desc = txt(row[5], 400);
      if (nombre) m.name = nombre;
      if (dur) m.duration = dur;
      if (min) m.minutos = min; else if (row[3]) avisos.push(`Modalidades: minutos de ${m.id} no válidos ("${row[3]}").`);
      if (pre) m.price = pre; else if (row[4]) avisos.push(`Modalidades: precio de ${m.id} no válido ("${row[4]}").`);
      if (desc) m.description = desc;
    }

    // Preguntas: pregunta | respuesta (en el orden de la planilla)
    const lista = (preg ?? []).slice(1).map((r) => ({ q: txt(r[0], 300), a: txt(r[1], 2000) })).filter((x) => x.q && x.a) as { q: string; a: string }[];
    if (lista.length) faq.splice(0, faq.length, ...lista);
    else if ((preg ?? []).length > 1) avisos.push('Preguntas: ninguna fila tiene pregunta y respuesta; se dejan las de antes.');

    // Textos: clave | texto
    for (const row of (tex ?? []).slice(1)) {
      const k = String(row[0] ?? '').trim() as ClaveTexto;
      if (!(k in textosBase)) continue;
      const t = txt(row[1], 400);
      if (t) textos[k] = t;
    }

    estadoPanel.leido = Date.now();
    estadoPanel.error = '';
    estadoPanel.avisos = avisos;
  } catch (e) {
    // Sin la planilla, la web sigue con lo último leído o con site.ts.
    estadoPanel.error = String((e as Error).message).slice(0, 300);
    cache = Date.now() - TTL + 60_000; // reintenta en 1 minuto
  }
}

/** Encabezado de caché para páginas que muestran contenido de la planilla. */
export const CACHE_PANEL = 'public, s-maxage=300, stale-while-revalidate=86400';
