# Primera Pausa — sitio web

Landing de orientación psicológica puntual. Astro + Tailwind, desplegado en Vercel.

## Editar contenido
**Panel (recomendado):** la planilla de Google cuyo ID está en `PANEL_SHEET_ID` manda sobre precios, modalidades, preguntas frecuentes y los textos de la portada. La lee la cuenta de Google conectada; los cambios se ven en unos 5 minutos. Si un valor no es válido se usa el de `site.ts`, y `/api/google/configurar` muestra los avisos.

Todo el contenido (textos, precios, modalidades, profesionales, FAQ, preguntas de seguridad y líneas de ayuda) está en **`src/data/site.ts`**. Se edita desde GitHub (ícono del lápiz), se hace commit y Vercel publica solo en ~1 minuto.

- Fotos de las profesionales: subirlas a `public/equipo/` y poner la ruta en `foto` (ej. `/equipo/nombre.jpg`).
- Documentos legales: `src/pages/condiciones-del-servicio.md` y `src/pages/politica-de-privacidad.md`. Si cambian, subir la versión en `legalVersions` (queda registrada en cada solicitud).

## Páginas
`/` landing · `/solicitar` formulario (seguridad → datos) · `/gracias` · `/lineas-de-ayuda` · `/condiciones-del-servicio` · `/politica-de-privacidad`

## Variables de entorno (Vercel → Settings → Environment Variables)
| Variable | Para qué |
|---|---|
| `RESEND_API_KEY` | Envío de solicitudes por email (resend.com) |
| `SOLICITUDES_TO` | Email(s) que reciben las solicitudes, separados por coma |
| `SOLICITUDES_FROM` | Remitente verificado, ej. `Primera Pausa <solicitudes@primerapausa.com.ar>` (opcional en pruebas) |
| `PUBLIC_GA_ID` | Google Analytics 4 (opcional) |
| `PUBLIC_META_PIXEL_ID` | Meta Pixel (opcional) |

| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | App de Google para leer y escribir la agenda |
| `GOOGLE_REFRESH_TOKEN` | Se obtiene en `/api/google/conectar?clave=ADMIN_KEY` |
| `ADMIN_KEY` | Clave para las páginas de administración de `/api/google/…` |
| `GCAL_ID_1`, `GCAL_ID_2` | (Opcional) ID fijo del calendario de cada profesional. Si no están, la web busca el calendario por su nombre (`calendario` en `site.ts`) |
| `CRON_SECRET` | (Opcional) clave para que el cron de Vercel libere las reservas vencidas cada 10 minutos |
| `GCAL_BUSY_1`, `GCAL_BUSY_2` | (Opcional) calendario personal de cada una, compartido como "libre/ocupado" |
| `PANEL_SHEET_ID` | (Opcional) ID de la planilla del panel de edición (precios, modalidades, preguntas y textos) |
| `MP_ACCESS_TOKEN` | Credencial de Mercado Pago (de prueba `TEST-…` en Preview, de producción en Production) |
| `MP_WEBHOOK_SECRET` | (Opcional) clave secreta de Webhooks de Mercado Pago para verificar los avisos |

GA y Pixel se cargan **solo en la home y en /gracias**, nunca en el formulario (datos de salud).

## Desarrollo
```
npm install
npm run dev
```

## Agenda y reservas
- Cada profesional tiene un calendario de Primera Pausa, llamado como dice `calendario` en `src/data/site.ts` (ej. "Primera Pausa · Bárbara"). Tiene que estar en la cuenta de Google conectada o compartido con ella con permiso para hacer cambios. La web lo encuentra por el nombre; `GCAL_ID_n` lo fija a mano si hace falta.
- **Disponibilidad:** todo evento de ese calendario cuyo título empieza con **"Disponible"** es horario reservable. Se puede repetir cada semana y cambiar una semana puntual. La web solo ofrece turnos dentro de esos bloques, sin pisar otros eventos y con el descanso de `agenda.margenMin`.
- **Reserva:** al reservar se crea "Reservado (pago pendiente)" y se retiene `agenda.reservaMin` minutos (prioritarias: `agenda.reservaPrioritariaMin`). El link de Mercado Pago vence a la misma hora, sin efectivo y en modo aprobado/rechazado.
- **Pago aprobado:** el aviso de Mercado Pago (`/api/mp-webhook`) confirma el turno, agrega Meet e invita a la persona. Si la retención ya venció: si el horario sigue libre se vuelve a crear; si no, se devuelve el pago (`agenda.pagoTardio`) y se avisa por mail.
- **Configurar Google en un entorno nuevo (ej. una vista previa):** abrir `/api/google/configurar?clave=ADMIN_KEY`. Muestra qué variables faltan, el URI exacto para autorizar en Google y el botón para conectar.
- **Horas por semana:** `/api/google/horas?clave=ADMIN_KEY`.
- **Liberar reservas vencidas:** se liberan solas cada vez que alguien mira la agenda, con el cron de `vercel.json` cada 10 minutos (solo en producción) y a mano en `/api/google/liberar?clave=ADMIN_KEY`.
- **Mercado Pago:** en vistas previas protegidas de Vercel, crear el "Protection Bypass for Automation" para que los avisos lleguen. En producción no hace falta si el sitio se sirve en el dominio propio, que no tiene protección.

## Kit de logo

`public/marca/` tiene el isotipo (naranja y bordó para fondo naranja), la versión circular para foto de perfil y el logo completo con texto blanco o bordó, en SVG y PNG. Se arman con Playfair Display 700 según el manual de marca.
