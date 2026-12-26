// auto-convertir: el Agente arma la remisión y la guía de cada orden de venta vigente sin remisión.
// Simulación (cron): guarda en auto_ordenes.plan lo que enviaría a Effi y no crea nada.
// Colombia (15-dic): orden de venta de iComfly → remisión desde la bodega de cada producto (remisionesColombia) y guía.
// Creación (Guatemala y Ecuador): cuando el dueño pulsa "Ejecutar" o "Ejecutar ahora" (?ahora=1), o sola en modo
// Automático (solo Guatemala), crea la remisión y después la
// guía, dejando cada paso en auto_eventos (bitácora en vivo) y el resultado o el error de Effi, con lo enviado y lo
// respondido, en el plan. En Automático también hace la guía de las remisiones vigentes sin guía (más de 15 minutos).
//
// POST /functions/v1/auto-convertir?cuenta=TIENDA_GT              (cabecera x-sync-token) ← auto_convertir_tick (cron)
// POST /functions/v1/auto-convertir?cuenta=TIENDA_GT&crear=1-6957  ← auto_decidir('ejecutar')
// POST /functions/v1/auto-convertir?cuenta=TIENDA_EC&ahora=1&solo=guias ← auto_pasar_a_guia ("Pasar de remisión a guía"):
//   solo las guías de las remisiones ya hechas, en tandas de 10 hasta acabarlas (se encadena si no alcanza el tiempo).
//
// Reglas (Guatemala, pedidas por el dueño):
// - Remisión desde la orden (action 3) con el convenio de dropshipping que trae la orden, sin cambiarlo.
// - Cliente con * al inicio del nombre (pedido recuperado de LucidBot) → centro de costos Recuperado.
// - Productos: se detectan con el filtro "articulo" de api/orden_v (la API no da el detalle de la orden).
//   Cantidad: la que siempre tuvo ese producto con ese total en las guías anteriores. Sin antecedentes → revisión.
// - Guía: transportadora, servicio y forma de pago de las guías hechas; remitente según el convenio; contenido,
//   valor declarado y recaudo tomados de la remisión.
//
// Ecuador (pedidas por el dueño): entrega en oficina ("Oficina Servientrega …", "RETIRA EN CS …") → Servientrega;
// las demás direcciones → Gintracom. Si Gintracom no deja hacer la guía, se repite con Servientrega y la ciudad queda
// en la memoria de cobertura (auto_cobertura). Las ciudades donde en los últimos días solo se ha despachado a domicilio
// por Servientrega también van directo por Servientrega. Como en Ecuador una persona hace las remisiones a mano, el
// agente también arma la guía de las remisiones vigentes sin guía.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const EFFI_API = 'https://effi.com.co/api';
const MIN_GAP_MS = 560;
const DAY_MS = 86_400_000;
const REGLAS_HORAS = 6;
const MAX_ORDENES = 15;
// Países donde la Torre crea en Effi, en Automático o cuando el dueño pulsa "Ejecutar ahora" o "Ejecutar". Costa Rica
// y Colombia están en prueba: no crean nada.
const PAISES_CREACION = ['TIENDA_GT', 'TIENDA_EC'];
// Países donde además se crea la remisión desde la orden. Ecuador no: la API de Effi falla al crearla (error 1452 dentro
// de Effi; en la web sí se crea), así que allá la remisión la hace una persona en Effi y la Torre hace la guía.
const PAISES_REMISION = ['TIENDA_GT'];
// Además de las cuentas de arriba, crean las cuentas cuyo país es Guatemala (remisión y guía, como TIENDA_GT) y
// Colombia (solo la guía de la remisión que sube iComfly, con las reglas del dueño: ver guiasColombia).
const creaEn = (cuenta: string) => PAISES_CREACION.includes(cuenta) || ['GT', 'CO'].includes(PAIS_DE[cuenta]);
const remisionEn = (cuenta: string) => PAISES_REMISION.includes(cuenta) || PAIS_DE[cuenta] === 'GT';
const ESPERA_GUIA_AHORA_MIN = 2; // "Ejecutar ahora": espera mínima tras la remisión, por si alguien está haciendo la guía
const MAX_CREAR = 8;          // creaciones por corrida (cada una tarda unos 12 s); el resto va en la siguiente
const MAX_GUIAS_AHORA = 10;   // "Ejecutar ahora": guías por corrida, de a 10 para no cargar el sistema (regla del dueño)
const ESPERA_GUIA_MIN = 15;   // remisiones hechas por otros: se espera este tiempo antes de hacerles la guía
const PAGINAS_REGLAS = 30;    // guías y remisiones de 10 días (Ecuador hace unas 250 guías al día)
const DIVISA: Record<string, string> = { TIENDA_GT: 'GTQ', TIENDA_EC: 'USD', TIENDA_CO: 'COP', TIENDA_CR: 'CRC' };
// Países que escogen transportadora por dirección (ids de transportadora en Effi). Los demás usan la más común.
const TRANSPORTE_PAIS: Record<string, { oficina: number; domicilio: number; respaldo: number }> = {
  TIENDA_EC: { oficina: 1, domicilio: 5, respaldo: 1 },   // 1 Servientrega · 5 Gintracom
};
// Transportadoras que en Effi piden además las medidas del paquete (alto, ancho, largo en cm): Servientrega,
// Coordinadora, Laarcourier y CAEX. Sin medidas Effi responde HTTP 500 vacío, y sin volumen "Volumen total es
// obligatorio": van las dos cosas. Regla del dueño: las medidas siempre son 1×1×1.
const MEDIDAS: Record<string, Record<number, { alto: number; ancho: number; largo: number }>> = {
  TIENDA_EC: { 1: { alto: 1, ancho: 1, largo: 1 }, 3: { alto: 1, ancho: 1, largo: 1 } },   // 1 Servientrega · 3 Laarcourier
};
const conMedidas = (cuenta: string, guia: Json) => {
  const m = MEDIDAS[cuenta]?.[Number(guia.transportadora)];
  if (!m || guia.alto) return guia;
  return { ...guia, ...m, volumen_total: guia.volumen_total || 1, idempotency_key: `${guia.idempotency_key}-m` };
};

type Json = Record<string, any>;

async function rpc(fn: string, body: unknown) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`supabase ${fn} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
async function tabla(path: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } });
  if (!res.ok) throw new Error(`supabase ${path.split('?')[0]} HTTP ${res.status}`);
  return res.json();
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Se revisa antes de cada creación: si el dueño pausó el automático, la corrida se detiene ahí mismo.
const sigueAutomatico = async (cuenta: string) =>
  ((await tabla(`auto_config?cuenta=eq.${cuenta}&select=modo`))[0]?.modo === 'automatico');

class Effi {
  private ultimo = 0;
  constructor(private key: string) {}
  async get(recurso: string, params: Record<string, string | number>): Promise<{ data: Json[]; paginas: number; total: number }> {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    let res: Response, j: Json | null;
    // Si Effi responde "Demasiadas peticiones" (429), se espera lo que pida y se reintenta en vez de cortar la corrida.
    for (let intento = 0; ; intento++) {
      const espera = this.ultimo + MIN_GAP_MS - Date.now();
      if (espera > 0) await sleep(espera);
      this.ultimo = Date.now();
      res = await fetch(`${EFFI_API}/${recurso}?${qs}`, { headers: { Authorization: `Bearer ${this.key}`, Accept: 'application/json' } });
      if (res.status !== 429 || intento >= 4) break;
      await sleep(1000 * Math.min(30, Number(res.headers.get('retry-after')) || 8));
    }
    j = await res.json().catch(() => null);
    if (!res.ok || !j?.ok) throw new Error(`${recurso} HTTP ${res.status}: ${j?.mensaje ?? 'sin respuesta'}`);
    return { data: j.data ?? [], paginas: Number(j.paginacion?.total_paginas ?? 1), total: Number(j.paginacion?.total ?? 0) };
  }
  // Crear en Effi: devuelve la respuesta tal cual (ok o el mensaje de error de Effi), sin lanzar excepción.
  async post(recurso: string, cuerpo: Json): Promise<{ status: number; ok: boolean; respuesta: Json | null }> {
    const espera = this.ultimo + MIN_GAP_MS - Date.now();
    if (espera > 0) await sleep(espera);
    this.ultimo = Date.now();
    const res = await fetch(`${EFFI_API}/${recurso}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.key}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(cuerpo),
    });
    const texto = await res.text();
    let j: Json | null = null;
    try { j = JSON.parse(texto); } catch { j = { texto: texto.slice(0, 2000) }; }
    return { status: res.status, ok: res.ok && j?.ok === true, respuesta: j };
  }
  async todas(recurso: string, params: Record<string, string | number>, maxPaginas = 8) {
    let out: Json[] = [];
    for (let p = 1; p <= maxPaginas; p++) {
      const r = await this.get(recurso, { ...params, por_pagina: 100, pagina: p });
      out = out.concat(r.data);
      if (p >= r.paginas) break;
    }
    return out;
  }
}

const masComun = <T,>(xs: T[]) => {
  const c = new Map<string, { v: T; n: number }>();
  for (const x of xs) { const k = JSON.stringify(x); c.set(k, { v: x, n: (c.get(k)?.n ?? 0) + 1 }); }
  return [...c.values()].sort((a, b) => b.n - a.n)[0]?.v;
};
const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
// "3 * DRENAJE LINFATICO 59ML. 1 * OFTALMIEL. " → [{cant: 3, nombre: 'DRENAJE LINFATICO 59ML'}, ...]
const lineas = (contenido: string) => [...contenido.matchAll(/(\d+)\s*\*\s*([^.]+)\./g)].map((m) => ({ cant: Number(m[1]), nombre: norm(m[2]) }));
// Entrega en oficina o punto de servicio de la transportadora (regla del dueño: todo eso va por Servientrega):
// "Oficina Servientrega QUEVEDO…", "RETIRA EN CS TULCAN…", "RECLAMA EN SERVIENTREGA MACHALA…", "recoge en oficina",
// "va a oficina", "punto de servicio".
const esOficina = (direccion: string) =>
  /\bOFICINA\b|\bPUNTO DE SERVICIO\b|\bRETIR(A|O|AR)\b|\bRECLAM(A|AR)\b|\bRECOG(E|ER)\b|\bEN SERVIENTREGA\b|\bCS\b/.test(norm(direccion ?? ''));
// Regla del dueño para todos los países: 1 paquete, 1 kg y volumen 1. Contenido y valor declarado se copian del
// documento de venta (contenido_check y valor_declarado_check en cada guía).
const camposTransporte = (t: Json) => ({
  transportadora: t.transportadora, t_servicio: t.t_servicio, t_forma_pago: t.t_forma_pago,
  cant_paquetes: 1, peso_total: 1, volumen_total: 1,
});

// Transportadora para un destino. Guatemala: la de siempre. Ecuador: oficina → Servientrega; ciudad sin cobertura
// de Gintracom (memoria o historial) → Servientrega; el resto → Gintracom.
function elegirTransporte(cuenta: string, reglas: Json, memoria: Set<number>, direccion: string, ciudad: number, nombreCiudad: string) {
  const tp = TRANSPORTE_PAIS[cuenta];
  if (!tp) return reglas?.transporte ? { t: { ...reglas.transporte, nombre: reglas.nombreTransportadora } as Json, motivo: '' } : null;
  const de = (id: number) => (reglas?.transportes?.[String(id)] ?? null) as Json | null;
  let id = tp.domicilio, motivo = 'entrega a domicilio';
  if (esOficina(direccion)) { id = tp.oficina; motivo = 'entrega en oficina'; }
  else if (memoria.has(ciudad) || reglas?.sinCobertura?.[String(ciudad)]) {
    id = tp.respaldo;
    motivo = `${String(de(tp.domicilio)?.nombre ?? 'la transportadora').split('|')[0].trim()} no tiene cobertura en ${nombreCiudad}`;
  }
  const t = de(id);
  return t ? { t, motivo } : null;
}

const primeraGuia = (g: { respuesta: Json | null }) => {
  const d = g.respuesta?.data as Json | undefined;
  return (Array.isArray(d) ? d[0] : d?.guias?.[0] ?? d) as Json | undefined;
};
const fallaGuia = (g: { ok: boolean }, p: Json | undefined) => !g.ok || (!!p && String(p.vigente) === '0');
const detalleGuia = (g: { status: number; respuesta: Json | null }, p: Json | undefined) => {
  const d = g.respuesta?.mensaje ?? p?.response ?? `HTTP ${g.status}`;
  return typeof d === 'string' ? d : JSON.stringify(d);
};

// Crea la guía. En Ecuador, si la transportadora de domicilio no la deja hacer, la ciudad queda en la memoria de
// cobertura y se repite con la de respaldo.
async function hacerGuia(api: Effi, cuenta: string, reglas: Json, guia: Json, destino: { ciudad: number; nombre: string },
  ev: (ok: boolean | null, mensaje: string, datos?: Json | null) => Promise<unknown>) {
  guia = conMedidas(cuenta, guia);
  let g = await api.post('guia_transporte', guia);
  let p = primeraGuia(g);
  const tp = TRANSPORTE_PAIS[cuenta];
  const respaldo = tp && reglas?.transportes?.[String(tp.respaldo)];
  if (fallaGuia(g, p) && tp && respaldo && Number(guia.transportadora) === tp.domicilio) {
    const detalle = detalleGuia(g, p);
    await rpc('auto_sin_cobertura', { p_cuenta: cuenta, p_transportadora: tp.domicilio, p_ciudad: destino.ciudad, p_nombre_ciudad: destino.nombre, p_motivo: detalle });
    await ev(null, `Gintracom no dejó hacer la guía (${detalle}). Se hace con Servientrega y ${destino.nombre} queda en la memoria de cobertura`, { enviado: guia, respuesta: g.respuesta, status: g.status });
    guia = conMedidas(cuenta, { ...guia, ...camposTransporte(respaldo), idempotency_key: `${guia.idempotency_key}-resp` });
    g = await api.post('guia_transporte', guia);
    p = primeraGuia(g);
  }
  return { g, p, guia, ok: !fallaGuia(g, p), detalle: detalleGuia(g, p) };
}

// Remisiones que Effi rechaza siempre igual y no se reintentan: ninguna transportadora tiene cobertura en la ciudad, o
// el cliente ya tiene una guía vigente igual (posible pedido repetido). Quedan pendientes en "Novedad en la orden" para
// que una persona decida. Devuelve remisión → lo que respondió Effi.
async function sinCoberturaTotal(cuenta: string) {
  const desde = new Date(Date.now() - 7 * DAY_MS).toISOString();
  const filas: { mensaje: string }[] = await tabla(
    `auto_eventos?cuenta=eq.${cuenta}&paso=eq.guia&ok=is.false&creado_en=gte.${desde}&select=mensaje` +
    '&or=(mensaje.ilike.*No%20hay%20cobertura*Servientrega*,mensaje.ilike.*Ya%20existe%20una%20gu*a%20de%20transporte%20vigente*)');
  return new Map(filas.map((f) => [Number(f.mensaje.match(/remisión (\d+)/)?.[1]), f.mensaje.replace(/^.*?: /, '')] as const).filter(([id]) => id));
}

// Memoria de cobertura: ciudades donde la transportadora de domicilio no dejó hacer guías.
async function memoriaCobertura(cuenta: string) {
  const tp = TRANSPORTE_PAIS[cuenta];
  if (!tp) return new Set<number>();
  const filas: { ciudad: number }[] = await tabla(`auto_cobertura?cuenta=eq.${cuenta}&transportadora=eq.${tp.domicilio}&select=ciudad`);
  return new Set(filas.map((f) => Number(f.ciudad)));
}

// Reglas aprendidas de las guías de los últimos 10 días: remitente por convenio y parámetros de la transportadora.
async function aprenderReglas(api: Effi, off: number, cuenta: string) {
  const hoy = new Date(Date.now() + off * 60_000);
  const desde = new Date(hoy.getTime() - 10 * DAY_MS).toISOString().slice(0, 10);
  const hasta = new Date(hoy.getTime() + DAY_MS).toISOString().slice(0, 10);
  const guias = await api.todas('guia_transporte', { desde, hasta }, PAGINAS_REGLAS);
  const rems = await api.todas('remision_v', { desde, hasta }, PAGINAS_REGLAS);
  const convenioDe = new Map(rems.map((r) => [`${r.sucursal}-${r.id}`, r.convenio_dropshipping]));
  const conDoc = guias.filter((g) => String(g.t_trans_ref) === '4' && g.vigente !== '0');
  const remitentes: Record<string, string> = {};
  const porConvenio = new Map<string, string[]>();
  for (const g of conDoc) {
    const conv = convenioDe.get(`${g.sucursal_ref}-${g.id_ref}`);
    if (!conv) continue;
    porConvenio.set(conv, [...(porConvenio.get(conv) ?? []), String(g.remitente)]);
  }
  for (const [conv, xs] of porConvenio) remitentes[conv] = masComun(xs)!;
  const transporte = masComun(conDoc.map((g) => ({
    transportadora: Number(g.transportadora), t_servicio: Number(g.id_t_servicio), t_forma_pago: Number(g.t_forma_pago),
    cant_paquetes: Number(g.cant_paquetes), peso_total: Number(g.peso_total),
  })));
  const nombreTransportadora = masComun(conDoc.map((g) => String(g.nombre_transportadora)));
  const formaPagoRemision = masComun(rems.filter((r) => r.vigente !== '0').map((r) => Number(r.t_forma_pago)));
  // Parámetros de cada transportadora (Ecuador usa dos, con forma de pago distinta).
  const transportes: Record<string, Json> = {};
  for (const id of new Set(conDoc.map((g) => String(g.transportadora)))) {
    const xs = conDoc.filter((g) => String(g.transportadora) === id);
    transportes[id] = {
      ...masComun(xs.map((g) => ({
        transportadora: Number(g.transportadora), t_servicio: Number(g.id_t_servicio), t_forma_pago: Number(g.t_forma_pago),
        cant_paquetes: Number(g.cant_paquetes), peso_total: Number(g.peso_total),
      }))),
      nombre: masComun(xs.map((g) => String(g.nombre_transportadora))), guias: xs.length,
    };
  }
  // Ciudades donde a domicilio solo se ha despachado con la de respaldo: ahí la de domicilio no tiene cobertura.
  let sinCobertura: Record<string, string> | undefined;
  const tp = TRANSPORTE_PAIS[cuenta];
  if (tp) {
    const porCiudad = new Map<string, { nombre: string; dom: number; resp: number }>();
    for (const g of conDoc) {
      if (esOficina(g.direccion_destinatario)) continue;
      const c = porCiudad.get(String(g.ciudad_destinatario)) ?? { nombre: String(g.nombre_ciudad_destinatario ?? ''), dom: 0, resp: 0 };
      if (Number(g.transportadora) === tp.domicilio) c.dom++;
      else if (Number(g.transportadora) === tp.respaldo) c.resp++;
      porCiudad.set(String(g.ciudad_destinatario), c);
    }
    sinCobertura = Object.fromEntries([...porCiudad].filter(([, c]) => c.dom === 0 && c.resp > 0).map(([k, c]) => [k, c.nombre]));
  }
  // Remitente más usado en todas las guías: para las remisiones sin convenio (Guatemala: las sube iComfly sin convenio).
  const remitenteGeneral = masComun(conDoc.map((g) => String(g.remitente)));
  return { remitentes, remitenteGeneral, transporte, nombreTransportadora, formaPagoRemision, transportes, sinCobertura, guias_vistas: conDoc.length };
}

// ahora = "Ejecutar ahora" del dueño: crea lo que esté listo aunque el país esté en Manual.
async function convertir(cuenta: string, ahora = false) {
  const [cfg] = await tabla(`auto_config?cuenta=eq.${cuenta}&select=modo,reglas,reglas_en`);
  if (!cfg || !['simular', 'automatico'].includes(cfg.modo)) return { omitida: 'modo sin conversión' };
  const keys: { slug: string; api_key: string }[] = await rpc('effi_get_api_keys', {});
  const key = keys.find((k) => k.slug === cuenta)?.api_key;
  if (!key) throw new Error('Sin API key');
  const [acc] = await tabla(`effi_accounts?slug=eq.${cuenta}&select=tz_offset_min`);
  const off = Number(acc?.tz_offset_min ?? 0);
  const api = new Effi(key);

  // Reglas (se recalculan cada 6 horas).
  let reglas = cfg.reglas;
  let reglasNuevas: Json | null = null;
  if (!reglas || !cfg.reglas_en || Date.now() - Date.parse(cfg.reglas_en) > REGLAS_HORAS * 3600_000) {
    reglas = reglasNuevas = await aprenderReglas(api, off, cuenta);
  }
  const memoria = await memoriaCobertura(cuenta);

  // Órdenes vigentes sin remisión de los últimos 3 días.
  const hoy = new Date(Date.now() + off * 60_000);
  const desde = new Date(hoy.getTime() - 3 * DAY_MS).toISOString().slice(0, 10);
  const hasta = new Date(hoy.getTime() + DAY_MS).toISOString().slice(0, 10);
  const pendientes = (await api.todas('orden_v', { desde, hasta, vigente: 1 })).filter((o) => !o.id_remision_v).slice(0, MAX_ORDENES);
  const planesGuia = TRANSPORTE_PAIS[cuenta] ? await planearGuias(api, cuenta, reglas, memoria, await sinCoberturaTotal(cuenta), desde, hasta) : [];
  if (!pendientes.length) {
    await rpc('auto_guardar_plan', { p_cuenta: cuenta, p_planes: planesGuia, p_reglas: reglasNuevas });
    return { pendientes: 0, guias: planesGuia.length };
  }

  // Artículos de la empresa (sin el concepto FLETE) y lo ya detectado antes.
  const articulos = (await api.todas('articulo', {})).filter((a) => a.vigente !== '0' && norm(a.descripcion ?? '') !== 'FLETE')
    .map((a) => ({ id: Number(a.id), nombre: norm(a.descripcion ?? '') }));
  const guardadas: Json[] = await tabla(`auto_ordenes?cuenta=eq.${cuenta}&id=in.(${pendientes.map((o) => o.id).join(',')})&select=sucursal,id,articulos`);
  const historial: { total: string; contenido: string; n: number }[] = await rpc('auto_historial_contenido', { p_cuenta: cuenta });
  const [centros] = await tabla(`auto_config?cuenta=eq.${cuenta}&select=centro_normal,centro_recuperado`);

  const planes: Json[] = [];
  for (const o of pendientes) {
    const plan: Json = {};
    const revision = (motivo: string) => planes.push({ sucursal: Number(o.sucursal), id: Number(o.id), articulos: plan.articulos ?? null, estado: 'revision', motivo, plan });

    // 1. Productos de la orden (filtro por artículo; se guarda para no repetir).
    let det = guardadas.find((g) => Number(g.id) === Number(o.id) && Number(g.sucursal) === Number(o.sucursal))?.articulos as { id: number; nombre: string }[] | null;
    if (!det) {
      det = [];
      for (const a of articulos) {
        const r = await api.get('orden_v', { id: o.id, sucursal: o.sucursal, articulo: a.id, desde, hasta, por_pagina: 1, pagina: 1 });
        if (r.total > 0) det.push(a);
      }
    }
    plan.articulos = det;
    if (!det.length) { revision('No se pudo identificar el producto de la orden'); continue; }

    // 2. Convenio (el que trae la orden) y centro de costos.
    const convenio = String(o.observacion ?? '').match(/Dropshipping:\s*([A-Za-z0-9]+)/)?.[1];
    if (!convenio) { revision('La orden no trae convenio de dropshipping'); continue; }
    const recuperado = String(o.nombre_cliente ?? '').trim().startsWith('*');
    const centro = recuperado ? centros.centro_recuperado : centros.centro_normal;

    // 3. Cantidades: la combinación de productos y total que ya existe en las guías.
    const total = Number(o.total);
    const nombres = det.map((a) => a.nombre).sort().join('|');
    const candidatas = historial
      .filter((h) => Math.abs(Number(h.total) - total) < 0.005)
      .map((h) => ({ l: lineas(h.contenido), n: Number(h.n) }))
      .filter((h) => h.l.length && h.l.map((x) => x.nombre).sort().join('|') === nombres)
      .sort((a, b) => b.n - a.n);
    if (!candidatas.length) {
      revision(`Sin antecedentes de cantidad: ${det.map((a) => a.nombre).join(' + ')} por ${total.toFixed(2)}`);
      continue;
    }
    if (det.length > 1) { revision('La orden trae varios productos: el precio de cada uno no se puede saber'); continue; }
    const cantidad = candidatas[0].l[0].cant;
    const precio = Math.round((total / cantidad) * 100) / 100;
    if (Math.abs(precio * cantidad - total) > 0.005) { revision(`El total ${total.toFixed(2)} no se divide exacto en ${cantidad} unidades`); continue; }

    // 4. Remitente según el convenio.
    const remitente = reglas?.remitentes?.[convenio];
    if (!remitente) { revision(`No hay guías anteriores con el convenio ${convenio} para saber el remitente`); continue; }
    const elegido = elegirTransporte(cuenta, reglas, memoria, String(o.direccion_cliente ?? ''), Number(o.ciudad_cliente), String(o.nombre_ciudad ?? ''));
    if (!elegido) { revision('No hay guías anteriores para saber la transportadora'); continue; }

    plan.remision = {
      idempotency_key: `torre-rv-${o.sucursal}-${o.id}`,
      action: 3,
      json_ref: JSON.stringify([{ sucursal: Number(o.sucursal), id: Number(o.id) }]),
      sucursal: Number(o.sucursal), bodega: Number(o.bodega ?? 1), centro_costos: centro,
      fecha_entrega: String(o.fecha_entrega ?? '').slice(0, 10), divisa: DIVISA[cuenta] ?? 'GTQ', trm: 1,
      cliente: o.cliente, id_pais_cliente: Number(o.pais_cliente), id_provincia_cliente: Number(o.provincia_cliente),
      id_ciudad_cliente: Number(o.ciudad_cliente), direccion_cliente: o.direccion_cliente,
      convenio_dropshipping: convenio,
      articulo: [det[0].id], descripcion: [det[0].nombre], cantidad: [cantidad], precio: [precio],
      t_forma_pago: [reglas.formaPagoRemision], valor_forma_pago: [total],
    };
    plan.guia = {
      idempotency_key: `torre-gt-${o.sucursal}-${o.id}`,
      sucursal: Number(o.sucursal), ...camposTransporte(elegido.t),
      contenido_check: true, valor_declarado_check: true,
      t_trans_ref: [4], sucursal_ref: [Number(o.sucursal)], id_ref: ['(id de la remisión creada)'],
      centro_costos: [centro], remitente: [Number(remitente)], destinatario: [o.cliente],
      id_pais_destinatario: [Number(o.pais_cliente)], id_provincia_destinatario: [Number(o.provincia_cliente)],
      id_ciudad_destinatario: [Number(o.ciudad_cliente)], direccion_destinatario: [o.direccion_cliente],
    };
    plan.resumen = {
      producto: det[0].nombre, cantidad, precio, total, convenio, recuperado, centro,
      remitente: Number(remitente), transportadora: elegido.t.nombre, motivo_transportadora: elegido.motivo, ciudad: o.nombre_ciudad,
      antecedentes: candidatas[0].n,
    };
    planes.push({ sucursal: Number(o.sucursal), id: Number(o.id), articulos: det, estado: 'lista', motivo: null, plan });
  }

  const n = await rpc('auto_guardar_plan', { p_cuenta: cuenta, p_planes: [...planes, ...planesGuia], p_reglas: reglasNuevas });
  const salida: Json = { pendientes: pendientes.length, planes: planes.length, listas: planes.filter((p) => p.estado === 'lista').length, guardadas: n };
  if ((cfg.modo === 'automatico' || ahora) && remisionEn(cuenta)) {
    salida.creadas = [];
    for (const p of planes.filter((x) => x.estado === 'lista').slice(0, MAX_CREAR)) {
      if (!ahora && !(await sigueAutomatico(cuenta))) break;
      salida.creadas.push(await crear(cuenta, p.sucursal, p.id, true));
    }
  }
  return salida;
}

// Guía de una remisión ya hecha en Effi (contenido, valor declarado y recaudo salen de la remisión).
const guiaDeRemision = (r: Json, t: Json, remitente: string | number, centro: number) => ({
  idempotency_key: `torre-gt-rv-${r.sucursal}-${r.id}`,
  sucursal: Number(r.sucursal), ...camposTransporte(t),
  contenido_check: true, valor_declarado_check: true,
  t_trans_ref: [4], sucursal_ref: [Number(r.sucursal)], id_ref: [Number(r.id)],
  centro_costos: [Number(r.centro_costos ?? centro)], remitente: [Number(remitente)], destinatario: [r.cliente],
  id_pais_destinatario: [Number(r.pais_cliente)], id_provincia_destinatario: [Number(r.provincia_cliente)],
  id_ciudad_destinatario: [Number(r.ciudad_cliente)], direccion_destinatario: [r.direccion_cliente],
});

// Plan de guía de las remisiones vigentes sin guía (en Ecuador las remisiones las hace una persona a mano): se guarda
// en la orden de origen, con la transportadora que toca y el porqué. No crea nada.
async function planearGuias(api: Effi, cuenta: string, reglas: Json, memoria: Set<number>, sinCobertura: Map<number, string>,
  desde: string, hasta: string) {
  const rems = (await api.todas('remision_v', { desde, hasta, vigente: 1 }, PAGINAS_REGLAS))
    .filter((r) => r.vigente !== '0' && !r.id_guia_transporte && r.convenio_dropshipping && Number(r.total) > 0);
  if (!rems.length) return [];
  const ordenes: Json[] = await tabla(`auto_ordenes?cuenta=eq.${cuenta}&id_remision=in.(${rems.map((r) => r.id).join(',')})&select=sucursal,id,sucursal_remision,id_remision,guia`);
  const [centros] = await tabla(`auto_config?cuenta=eq.${cuenta}&select=centro_normal,centro_recuperado`);
  const planes: Json[] = [];
  for (const r of rems) {
    const o = ordenes.find((x) => Number(x.id_remision) === Number(r.id) && Number(x.sucursal_remision) === Number(r.sucursal));
    if (!o || o.guia) continue;
    const base = { sucursal: Number(o.sucursal), id: Number(o.id) };
    const plan: Json = { remision_existente: { sucursal: Number(r.sucursal), id: Number(r.id) } };
    const cobertura = sinCobertura.get(Number(r.id));
    if (cobertura) {
      const repetido = /Ya existe una gu.a de transporte vigente/.test(cobertura);
      planes.push({ ...base, estado: 'revision', plan, motivo: repetido
        ? `Pendiente: el cliente ya tiene una guía vigente igual, posible pedido repetido (Effi: ${cobertura}). Una persona revisa y decide.`
        : `Pendiente: ninguna transportadora cubre ${r.nombre_ciudad ?? 'la ciudad'} (Effi: ${cobertura}). Una persona revisa y decide.` });
      continue;
    }
    const remitente = reglas?.remitentes?.[r.convenio_dropshipping];
    if (!remitente) { planes.push({ ...base, estado: 'revision', motivo: `No hay guías anteriores con el convenio ${r.convenio_dropshipping} para saber el remitente`, plan }); continue; }
    const elegido = elegirTransporte(cuenta, reglas, memoria, String(r.direccion_cliente ?? ''), Number(r.ciudad_cliente), String(r.nombre_ciudad ?? ''));
    if (!elegido) { planes.push({ ...base, estado: 'revision', motivo: 'No hay guías anteriores para saber la transportadora', plan }); continue; }
    plan.guia = guiaDeRemision(r, elegido.t, remitente, centros.centro_normal);
    plan.resumen = {
      solo_guia: true, remision: Number(r.id_transaccion ?? r.id), total: Number(r.total), ciudad: r.nombre_ciudad,
      transportadora: elegido.t.nombre, motivo_transportadora: elegido.motivo, remitente: Number(remitente),
      recuperado: Number(r.centro_costos) === Number(centros.centro_recuperado),
    };
    planes.push({ ...base, estado: 'lista', motivo: null, plan });
  }
  return planes;
}

// Automático: guía para las remisiones vigentes sin guía de los últimos 3 días (las que hizo alguien a mano o las que
// quedaron sin guía por un error), con más de ESPERA_GUIA_MIN minutos para no chocar con quien la esté haciendo.
async function guiasPendientes(cuenta: string, ahora = false) {
  const [cfg] = await tabla(`auto_config?cuenta=eq.${cuenta}&select=modo,reglas,centro_normal`);
  const gt = PAIS_DE[cuenta] === 'GT';
  if ((cfg?.modo !== 'automatico' && !ahora) || !creaEn(cuenta) || (!cfg.reglas && !gt)) return [];
  const espera = (ahora ? ESPERA_GUIA_AHORA_MIN : ESPERA_GUIA_MIN) * 60_000;
  const keys: { slug: string; api_key: string }[] = await rpc('effi_get_api_keys', {});
  const key = keys.find((k) => k.slug === cuenta)?.api_key;
  if (!key) return [];
  const api = new Effi(key);
  // Guatemala: si las reglas guardadas no traen el remitente general (remisiones de iComfly sin convenio), se aprenden ya.
  if (gt && !cfg.reglas?.remitenteGeneral) {
    const [acc] = await tabla(`effi_accounts?slug=eq.${cuenta}&select=tz_offset_min`);
    cfg.reglas = await aprenderReglas(api, Number(acc?.tz_offset_min ?? -360), cuenta);
  }
  const memoria = await memoriaCobertura(cuenta);
  const sinCobertura = await sinCoberturaTotal(cuenta);
  const hoy = Date.now();
  // Guatemala (como Colombia): guías de 30 días, también anuladas, y celulares con guía vigente en 10 días.
  const conGuiaGt = new Set<string>();
  const celGt = new Map<string, string[]>();
  if (gt) {
    const dd = (n: number) => new Date(hoy + n * DAY_MS).toISOString().slice(0, 10);
    for (const g of await api.todas('guia_transporte', { desde: dd(-30), hasta: dd(2) }, PAGINAS_REGLAS)) {
      conGuiaGt.add(String(g.id_ref));
      if (String(g.vigente) === '1' && !g.fecha_anular && String(g.fecha_trans ?? '').slice(0, 10) >= dd(-10)) {
        const t = String(g.telefonos_destinatario ?? '').replace(/\D/g, '').slice(-8);
        if (t) celGt.set(t, [...(celGt.get(t) ?? []), String(g.id_transaccion ?? g.guia ?? '')]);
      }
    }
  }
  const desde = new Date(hoy - 3 * DAY_MS).toISOString().slice(0, 10), hasta = new Date(hoy + 2 * DAY_MS).toISOString().slice(0, 10);
  const rems = (await api.todas('remision_v', { desde, hasta, vigente: 1 }, PAGINAS_REGLAS))
    .filter((r) => r.vigente !== '0' && !r.id_guia_transporte && Number(r.total) > 0)
    // Guatemala: toda remisión que llegue sale con guía, la suba iComfly solo o se reenvíe a mano desde Pedidos
    // (17-dic-2026, David: «la idea es que lo que le llegue salga»). Las de oficina de otra transportadora,
    // celular extranjero o celular repetido siguen frenadas más abajo.
    .filter((r) => r.convenio_dropshipping || gt)
    // Guatemala: remisiones que alguna vez tuvieron guía (hecha a mano o anulada) no se vuelven a despachar solas.
    .filter((r) => !gt || !conGuiaGt.has(String(r.id)))
    .filter((r) => hoy - Date.parse(`${String(r.fecha_trans).replace(' ', 'T')}Z`) > espera)
    .filter((r) => !sinCobertura.has(Number(r.id)))
    .slice(0, ahora ? MAX_GUIAS_AHORA : MAX_CREAR);
  const hechas: Json[] = [];
  for (const r of rems) {
    if (!ahora && !(await sigueAutomatico(cuenta))) break;
    const [orden] = await tabla(`auto_ordenes?cuenta=eq.${cuenta}&sucursal_remision=eq.${r.sucursal}&id_remision=eq.${r.id}&select=sucursal,id,guia`);
    // Effi a veces no marca la guía en la remisión aunque exista (hecha a mano): si la Torre ya la tiene, no se hace otra.
    if (orden?.guia) continue;
    const ev = (ok: boolean | null, mensaje: string, datos: Json | null = null) =>
      rpc('auto_evento', { p_cuenta: cuenta, p_sucursal: orden?.sucursal ?? null, p_id: orden?.id ?? null, p_paso: 'guia', p_ok: ok, p_mensaje: mensaje, p_datos: datos });
    if (gt) {
      // Entrega en oficina de otra transportadora (Forza, Guatex, Car Express…): CAEX no entrega ahí.
      const dirGt = String(r.direccion_cliente ?? '').toLowerCase();
      if (/oficina|recoger en/.test(dirGt) && !/caex|cargo expreso/.test(dirGt)) {
        await ev(false, `Remisión ${r.id}: a revisar, pide recoger en oficina de otra transportadora («${String(r.direccion_cliente).slice(0, 60)}»); en Guatemala solo hay CAEX`);
        continue;
      }
      // Celular que no es de Guatemala (8 dígitos, prefijo 502 si trae código de país).
      const celTodo = String(r.telefono_cliente ?? '').replace(/\D/g, '');
      if (celTodo.length !== 8 && !(celTodo.length === 11 && celTodo.startsWith('502'))) {
        await ev(false, `Remisión ${r.id}: a revisar, el celular ${celTodo || 'vacío'} no es de Guatemala`);
        continue;
      }
      const cel = String(r.telefono_cliente ?? '').replace(/\D/g, '').slice(-8);
      if (cel && celGt.get(cel)?.length) {
        await ev(false, `Remisión ${r.id}: a revisar, el mismo celular ya tiene guía reciente (${celGt.get(cel)!.join(', ')}): posible pedido repetido`);
        continue;
      }
    }
    const remitente = r.convenio_dropshipping ? cfg.reglas.remitentes?.[r.convenio_dropshipping] : cfg.reglas.remitenteGeneral;
    if (!remitente) { await ev(false, `Remisión ${r.id}: no hay guías anteriores con el convenio ${r.convenio_dropshipping} para saber el remitente`); continue; }
    const elegido = elegirTransporte(cuenta, cfg.reglas, memoria, String(r.direccion_cliente ?? ''), Number(r.ciudad_cliente), String(r.nombre_ciudad ?? ''));
    if (!elegido) { await ev(false, `Remisión ${r.id}: no hay guías anteriores para saber la transportadora`); continue; }
    const guia = guiaDeRemision(r, elegido.t, remitente, cfg.centro_normal);
    await ev(null, `${ahora ? 'Ejecutar ahora' : 'Automático'}: haciendo la guía de la remisión ${r.id} (estaba sin guía)${elegido.motivo ? ` por ${String(elegido.t.nombre).split('|')[0].trim()}: ${elegido.motivo}` : ''}…`, { enviado: guia });
    const h = await hacerGuia(api, cuenta, cfg.reglas, guia, { ciudad: Number(r.ciudad_cliente), nombre: String(r.nombre_ciudad ?? '') }, ev);
    if (!h.ok) {
      await ev(false, `Effi no dejó crear la guía de la remisión ${r.id}: ${h.detalle}`, { enviado: h.guia, respuesta: h.g.respuesta, status: h.g.status });
      hechas.push({ remision: r.id, ok: false });
      continue;
    }
    await ev(true, `Guía ${h.p?.guia ?? ''} creada para la remisión ${r.id}`, { respuesta: h.g.respuesta });
    if (gt) { const c8 = String(r.telefono_cliente ?? '').replace(/\D/g, '').slice(-8); if (c8) celGt.set(c8, [...(celGt.get(c8) ?? []), String(h.p?.guia ?? '')]); }
    hechas.push({ remision: r.id, ok: true, guia: h.p?.guia });
  }
  return hechas;
}

// Crea en Effi la remisión y la guía de UNA orden que el dueño mandó a ejecutar.
async function crear(cuenta: string, sucursal: number, id: number, automatico = false) {
  const ev = (paso: string, ok: boolean | null, mensaje: string, datos: Json | null = null) =>
    rpc('auto_evento', { p_cuenta: cuenta, p_sucursal: sucursal, p_id: id, p_paso: paso, p_ok: ok, p_mensaje: mensaje, p_datos: datos });
  const resultado = (estado: 'creada' | 'error', motivo: string | null, datos: Json) =>
    rpc('auto_resultado', { p_cuenta: cuenta, p_sucursal: sucursal, p_id: id, p_estado: estado, p_motivo: motivo, p_resultado: datos });

  if (!creaEn(cuenta)) throw new Error('La creación no está montada para este país');
  const [fila] = await tabla(`auto_ordenes?cuenta=eq.${cuenta}&sucursal=eq.${sucursal}&id=eq.${id}&select=plan,plan_estado,decision`);
  // Orden recién llegada que la vigilancia (cada 2 minutos) aún no registra: no es error, se crea en la próxima corrida.
  if (automatico && !fila) return { creada: false, motivo: 'aún no registrada' };
  const autorizada = automatico ? fila?.plan_estado === 'lista' : fila?.decision === 'ejecutar';
  if (!fila || !autorizada || !(fila.plan?.remision || (fila.plan?.remision_existente && fila.plan?.guia))) {
    await ev('fin', false, automatico ? 'Automático: la orden ya no estaba lista para crear' : 'La orden no está marcada para ejecutar o no tiene plan');
    return { creada: false };
  }
  if (automatico) await ev('inicio', null, `Automático: convirtiendo la OV ${id} (${fila.plan?.resumen?.cantidad ?? ''} × ${fila.plan?.resumen?.producto ?? ''})`);
  const plan = fila.plan as Json;
  const previo = (plan.resultado ?? {}) as Json;
  const keys: { slug: string; api_key: string }[] = await rpc('effi_get_api_keys', {});
  const key = keys.find((k) => k.slug === cuenta)?.api_key;
  if (!key) throw new Error('Sin API key');
  const api = new Effi(key);

  // 1. Remisión (si un intento anterior ya la creó, se reutiliza y solo se reintenta la guía). Si la remisión ya
  // existía (la hizo una persona), se revisa que siga vigente y sin guía.
  let remision = previo.remision as Json | undefined;
  const existente = plan.remision_existente as { sucursal: number; id: number } | undefined;
  if (!remision?.id && existente) {
    await ev('remision', null, `Revisando en Effi que la remisión ${existente.id} siga vigente y sin guía`);
    const hoy = Date.now();
    const desde = new Date(hoy - 30 * DAY_MS).toISOString().slice(0, 10), hasta = new Date(hoy + 2 * DAY_MS).toISOString().slice(0, 10);
    const esta = (r: Json) => Number(r.id) === Number(existente.id) && Number(r.sucursal) === Number(existente.sucursal);
    let rem = (await api.get('remision_v', { id: existente.id, sucursal: existente.sucursal, desde, hasta, por_pagina: 5, pagina: 1 })).data.find(esta);
    if (!rem) rem = (await api.todas('remision_v', { desde: new Date(hoy - 3 * DAY_MS).toISOString().slice(0, 10), hasta, vigente: 1 }, PAGINAS_REGLAS)).find(esta);
    if (!rem || rem.vigente === '0' || rem.id_guia_transporte) {
      const motivo = rem?.id_guia_transporte ? `La remisión ${existente.id} ya tiene guía ${rem.guia ?? ''} (la hizo alguien más)` : `La remisión ${existente.id} ya no está vigente en Effi`;
      await ev('remision', false, motivo);
      await resultado('error', motivo, { paso: 'remision' });
      return { creada: false, motivo };
    }
    remision = { id: Number(rem.id), sucursal: Number(rem.sucursal), id_transaccion: rem.id_transaccion };
  }
  if (!remision?.id && !remisionEn(cuenta)) {
    const motivo = 'En este país Effi no deja crear la remisión por API (error 1452 dentro de Effi). Hazla en Effi y la Torre hace la guía.';
    await ev('remision', false, motivo);
    await resultado('error', motivo, { paso: 'remision' });
    return { creada: false, motivo };
  }
  if (!remision?.id) {
    await ev('remision', null, 'Revisando en Effi que la orden siga vigente y sin remisión');
    const hoy = Date.now();
    const desde = new Date(hoy - 30 * DAY_MS).toISOString().slice(0, 10), hasta = new Date(hoy + 2 * DAY_MS).toISOString().slice(0, 10);
    const [orden] = (await api.get('orden_v', { id, sucursal, desde, hasta, por_pagina: 1, pagina: 1 })).data;
    if (!orden || orden.vigente === '0' || orden.id_remision_v) {
      const motivo = orden?.id_remision_v ? `La orden ya tiene la remisión RV ${orden.id_remision_v} (la hizo alguien más)` : 'La orden ya no está vigente en Effi';
      await ev('remision', false, motivo);
      await resultado('error', motivo, { paso: 'remision' });
      return { creada: false, motivo };
    }
    await ev('remision', null, 'Creando la remisión de venta en Effi…', { enviado: plan.remision });
    const r = await api.post('remision_v', plan.remision);
    if (!r.ok) {
      const motivo = `Effi no dejó crear la remisión: ${r.respuesta?.mensaje ?? `HTTP ${r.status}`}`;
      await ev('remision', false, motivo, { enviado: plan.remision, respuesta: r.respuesta, status: r.status });
      await resultado('error', motivo, { paso: 'remision', enviado: plan.remision, respuesta: r.respuesta, status: r.status });
      return { creada: false, motivo };
    }
    remision = r.respuesta?.data as Json;
    await ev('remision', true, `Remisión ${remision?.id_transaccion ?? remision?.id} creada por ${remision?.total ?? ''}`, { respuesta: r.respuesta });
  }

  // 2. Guía de transporte con la remisión recién creada.
  // Effi responde { data: { guias: [ {id, guia, vigente, response, url_guia_transportadora, …} ], cantidad } }.
  const [cfgReglas] = await tabla(`auto_config?cuenta=eq.${cuenta}&select=reglas`);
  const guiaBase = { ...plan.guia, id_ref: [Number(remision!.id)], sucursal_ref: [Number(remision!.sucursal ?? sucursal)] };
  await ev('guia', null, 'Creando la guía de transporte en Effi…', { enviado: guiaBase });
  const h = await hacerGuia(api, cuenta, cfgReglas?.reglas, guiaBase,
    { ciudad: Number(plan.guia?.id_ciudad_destinatario?.[0]), nombre: String(plan.resumen?.ciudad ?? '') },
    (ok, mensaje, datos = null) => ev('guia', ok, mensaje, datos));
  const { g, p: primera, guia } = h;
  if (!h.ok) {
    const motivo = `Remisión ${remision!.id_transaccion ?? remision!.id} creada, pero Effi no dejó crear la guía: ${h.detalle}`;
    await ev('guia', false, motivo, { enviado: guia, respuesta: g.respuesta, status: g.status });
    await resultado('error', motivo, { paso: 'guia', remision, enviado: guia, respuesta: g.respuesta, status: g.status });
    return { creada: false, motivo };
  }
  const numero = primera?.guia ?? primera?.id_transaccion ?? primera?.id;
  await ev('guia', true, `Guía ${numero ?? ''} creada`, { respuesta: g.respuesta });
  await resultado('creada', null, { remision, guia: primera });
  await ev('fin', true, `Orden ${id} lista: remisión ${remision!.id_transaccion ?? remision!.id} y guía ${numero ?? ''}`);
  return { creada: true, remision: remision!.id, guia: numero };
}

// ── Colombia (reglas del dueño, 3-dic; copiadas de su despachador reglas.py) ──────────────────────────────────────────
// En Colombia iComfly sube cada pedido a Effi como remisión ("PPAL-…") y el agente solo hace la guía. Sin orden de venta,
// así que el plan no aparece en la lista de órdenes: cada paso queda en la bitácora (auto_eventos).
// - Transportadora: Bogotá, Medellín y Cali → Domina (solo bodega propia); pueblos donde PROFIX mostró que Inter o
//   Servientrega entregan mejor → esa; el resto → Envía. Ya pagado → la versión «sin recaudo».
// - A revisar (no se crea): zona con más de 30 % de devolución (PROFIX), municipio que solo entrega en oficina, otro
//   pedido o guía reciente del mismo celular, precio no oficial, dirección o celular raro, proveedor sin aprobar.
// - Flete mayor a $30.000: la guía queda creada y se avisa en la bitácora (David decide si se anula).
// PROFIX no tiene API: esta tabla es su lectura del 3-dic. Si PROFIX cambia, se actualiza aquí.
const normCo = (s: string) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
type Transp = { transportadora: number; t_servicio: number; t_forma_pago: number; est_guia?: number; nombre: string };
const CO_T: Record<string, Transp> = {
  DOMINA: { transportadora: 8, t_servicio: 1, t_forma_pago: 1, nombre: 'Domina' },
  DOMINA_SR: { transportadora: 9, t_servicio: 1, t_forma_pago: 1, nombre: 'Domina sin recaudo' },
  ENVIA: { transportadora: 1, t_servicio: 12, t_forma_pago: 4, nombre: 'Envía' },
  ENVIA_SR: { transportadora: 2, t_servicio: 12, t_forma_pago: 4, nombre: 'Envía sin recaudo' },
  INTER: { transportadora: 4, t_servicio: 1, t_forma_pago: 2, est_guia: 1, nombre: 'Inter' },
  INTER_SR: { transportadora: 5, t_servicio: 1, t_forma_pago: 2, est_guia: 1, nombre: 'Inter sin recaudo' },
  SERVIENTREGA: { transportadora: 6, t_servicio: 2, t_forma_pago: 2, est_guia: 96, nombre: 'Servientrega' },
};
const CO_CIUDADES_DOMINA = new Set(['bogota d.c.', 'medellin', 'cali']);
const CO_ALTERNA: Record<string, 'INTER' | 'SERVIENTREGA'> = { une: 'INTER', 'san pablo': 'INTER', choconta: 'INTER', 'puerto nare': 'INTER', ayapel: 'INTER', tibu: 'SERVIENTREGA' };
const CO_ZONAS_RIESGO = new Set(['puerto santander', 'risaralda', 'tibu']);
const CO_SOLO_OFICINA = new Set(['alejandria', 'caicedo', 'chigorodo', 'caceres', 'el bagre', 'mutata', 'peque', 'turbo', 'zaragoza',
  'montecristo', 'rio viejo', 'santa rosa del sur', 'marmato', 'solita', 'argelia', 'buenos aires', 'pailitas', 'paratebueno',
  'puerto libertador', 'valencia', 'campoalegre', 'plato', 'sabanas de san angel', 'guamal', 'cumbal', 'ipiales', 'orito',
  'puerto asis', 'fresno', 'ortega', 'puerto carreno']);
const CO_A_VECES_OFICINA = new Set(['san alberto', 'barbacoas', 'mocoa', 'buenaventura']);
// En esos municipios la guía sale a la casa si la dirección está completa: vía con número y placa (Calle 10 # 20-30)
// o manzana y casa (Mz 1 Cs 2). Si no, o si pide recoger en oficina, queda a revisar (26-dic-2026, David: «sí, cambia la regla»).
const direccionCompletaCo = (dir: string) => {
  const d = normCo(dir);
  if (/\b(reclam|recog|recoj|retir)|\b(en|a) (la )?oficina\b|\boficina (principal )?(de )?(la )?(inter|servi|envia|coordi|domina|transport)/.test(d)) return false;
  return /\b(calle|cll?|carrera|cra|kra?|cr|avenida|av|diagonal|diag|dg|transversal|transv|tv)\b\.?\s*\d{1,3}\s*[a-z]{0,3}\s*(#|n[ro°º]*\.?|-)?\s*\d{1,3}\s*[a-z]{0,3}\s*-\s*\d{1,3}\b/.test(d)
    || /\b(manzana|mz)\.?\s*(\d+\s?[a-z]?|[a-z]\d*)\b[\s,.-]*(casa|cs|lote|lt)\.?\s*#?\s*\d+/.test(d);
};
const CO_FLETE_MAX = 30000;
const CO_VENTANA_DIAS = 3;
// Bodegas (convenio dropshipping de Effi): remitente de la guía, si puede ir por Domina y precios oficiales (bodega propia).
type BodegaCo = { nombre: string; remitente: number; domina: boolean; activa: boolean; precios: Record<string, number[]> | null };
const CO_PROPIA: BodegaCo = { nombre: 'Bodega Bogotá (Lipenza/Kids)', remitente: 2, domina: true, activa: true,
  precios: { '15': [119990, 109990, 159990, 199990, 209970, 143990], '17': [109990, 159990, 209990] } };
const CO_BODEGAS: Record<string, BodegaCo> = {
  '': CO_PROPIA, DwGT86eu: CO_PROPIA,
  ct8FJkRn: { nombre: 'DENUEVOO (Cali)', remitente: 6, domina: false, activa: true, precios: null },
  LO9mhjom: { nombre: 'OHHOMIE (Bogotá)', remitente: 7, domina: false, activa: true, precios: null },
  eqUdg2YM: { nombre: 'IMPORHOUSE (Bogotá)', remitente: 10, domina: false, activa: true, precios: null },
  OwJxNmvM: { nombre: 'KROMBI', remitente: 9, domina: false, activa: false, precios: null },
  Q4JySbQ9: { nombre: 'KROMBI', remitente: 9, domina: false, activa: false, precios: null },
};
// Producto → de dónde sale (sacado de las remisiones y guías reales de Effi, 14-dic). iComfly sube todo a la bodega
// principal (Bogotá); si el artículo sale de otra bodega o proveedor, el agente no hace la guía y dice qué cambiar en Effi.
// bodega: texto que debe tener el nombre de la bodega de Effi ('' = no se revisa); convenio: '' = sin convenio (bodega propia).
// Domina desde Bodega Cali a Bogotá, Medellín y Cali (David, 14-dic).
// 7 = Carrera 99 #4A-10 Meléndez; el 6 es la dirección vieja (David, 18-dic-2026). Domina rechazó la primera guía con el 7
// y Effi lo tiene que arreglar; mientras tanto Cali sale por Envía (David: «si envía aceptó de una»).
const CO_CALI: BodegaCo = { nombre: 'Bodega Cali', remitente: 7, domina: false, activa: true, precios: null };
const CO_ARTICULOS: Record<string, { producto: string; convenio: string; bodega: string }> = {
  '15': { producto: 'Lipenza', convenio: 'DwGT86eu', bodega: 'bogota' },
  '17': { producto: 'Kids Fokkus', convenio: 'DwGT86eu', bodega: 'bogota' },
  '38': { producto: 'Gancho', convenio: '', bodega: 'cali' },
  '47': { producto: 'Limpiador de farolas', convenio: '', bodega: 'cali' },
  '39': { producto: 'Tijera Clever Cutter', convenio: 'ct8FJkRn', bodega: '' },
  '40': { producto: 'Lámpara solar 616', convenio: 'LO9mhjom', bodega: '' },
  '41': { producto: 'Picatodo', convenio: 'eqUdg2YM', bodega: '' },
};
// Bodega de la remisión: Bodega Cali va sin convenio; las demás, por su convenio (vacío = bodega propia Bogotá).
// iComfly carga todo en Bogotá: si todos los artículos son de Bodega Cali, la guía sale de Cali igual (David no quiere
// intervenir a mano; el inventario queda descontado de la bodega en que la cargó iComfly).
function bodegaCo(convenio: string, bodegaEffi: string, items: Json[] = []): BodegaCo | undefined {
  const arts = items.map((x) => CO_ARTICULOS[String(x.articulo)]);
  if (!convenio && (normCo(bodegaEffi).includes('cali') || (arts.length && arts.every((a) => a?.bodega === 'cali')))) return CO_CALI;
  return CO_BODEGAS[convenio];
}
function proveedorCo(items: Json[], convenio: string, bodegaEffi: string): string[] {
  const m: string[] = [];
  const esPropia = (c: string) => c === '' || c === 'DwGT86eu';
  for (const a of new Set(items.map((x) => String(x.articulo)))) {
    const art = CO_ARTICULOS[a];
    if (!art) { m.push(`artículo ${a} sin bodega en las reglas: decir de dónde sale`); continue; }
    const cambiar: string[] = [];
    if (art.bodega && art.bodega !== 'cali' && !normCo(bodegaEffi).includes(art.bodega)) cambiar.push(`bodega ${art.bodega === 'cali' ? '«Bodega Cali»' : '«Bogota»'}`);
    const convOk = art.bodega === 'cali' ? convenio === '' : esPropia(art.convenio) ? esPropia(convenio) : convenio === art.convenio;
    if (!convOk) cambiar.push(art.convenio && !esPropia(art.convenio) ? `convenio ${CO_BODEGAS[art.convenio].nombre} (${art.convenio})` : 'sin convenio de dropshipping');
    if (cambiar.length) m.push(`${art.producto} (art. ${a}) sale de ${art.bodega === 'cali' ? 'Bodega Cali' : (CO_BODEGAS[art.convenio]?.nombre ?? 'Bogotá')}: en Effi poner ${cambiar.join(' y ')}`);
  }
  return m;
}
function transportadoraCo(ciudad: string, bod: BodegaCo, sinRecaudo: boolean): Transp {
  const c = normCo(ciudad);
  const alt = CO_ALTERNA[c];
  if (alt === 'INTER') return sinRecaudo ? CO_T.INTER_SR : CO_T.INTER;
  if (alt && !sinRecaudo) return CO_T[alt];
  const domina = CO_CIUDADES_DOMINA.has(c) && bod.domina;
  if (sinRecaudo) return domina ? CO_T.DOMINA_SR : CO_T.ENVIA_SR;
  return domina ? CO_T.DOMINA : CO_T.ENVIA;
}
const telCo = (s: string) => String(s ?? '').replace(/\D/g, '').slice(-10);
// Fecha de entrega: N días hábiles (el domingo no hay reparto).
function entregaCo(hoy: Date, dias: number) {
  const d = new Date(hoy);
  while (dias) { d.setUTCDate(d.getUTCDate() + 1); if (d.getUTCDay() !== 0) dias--; }
  return d.toISOString().slice(0, 10);
}

// Revisa las remisiones vigentes sin guía de los últimos 3 días. Simular: deja en la bitácora qué guía haría (una vez cada
// 6 horas por remisión). Automático o «Ejecutar ahora»: la crea. Devuelve lo hecho.
// ── Colombia: orden de venta de iComfly → remisión con la bodega de cada producto (pedido por el dueño, 15-dic) ──────
// iComfly sube a Effi una ORDEN de venta (no pide existencias). El agente la pasa a remisión desde la bodega donde está
// el producto (CO_ARTICULOS): Bodega Cali sin convenio; Lipenza y Kids en Bogotá con su convenio; proveedores en
// Palmira con el suyo. Cantidades, precios y forma de pago se copian de la orden. La guía la hace guiasColombia después.
const CO_BODEGA_ID: Record<string, number> = { bogota: 2, palmira: 3, cali: 4 };
async function avisoUnaVez(cuenta: string, mensaje: string) {
  const [ya] = await tabla(`auto_eventos?cuenta=eq.${cuenta}&mensaje=eq.${encodeURIComponent(mensaje)}&select=id&limit=1`).catch(() => []);
  if (!ya) await rpc('auto_evento', { p_cuenta: cuenta, p_sucursal: null, p_id: null, p_paso: 'remision', p_ok: false, p_mensaje: mensaje, p_datos: null });
}
async function pausarCuenta(cuenta: string) {
  await fetch(`${SUPABASE_URL}/rest/v1/auto_config?cuenta=eq.${cuenta}`, {
    method: 'PATCH',
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ modo: 'simular' }),
  }).catch(() => {});
}
export function planRemisionCo(o: Json): { remision?: Json; problema?: string } {
  const det: Json[] = Array.isArray(o.lista_detalles) ? o.lista_detalles : [];
  if (!det.length) return { problema: 'la orden no trae artículos' };
  const destinos = new Set<string>();
  let convenio = '';
  for (const d of det) {
    const art = CO_ARTICULOS[String(d.articulo)];
    if (!art) return { problema: `artículo ${d.articulo} (${d.descripcion ?? ''}) sin bodega en las reglas: decir de dónde sale` };
    const bodega = art.bodega === 'cali' ? 'cali' : art.convenio === 'DwGT86eu' ? 'bogota' : 'palmira';
    destinos.add(`${bodega}|${art.convenio}`);
    convenio = art.convenio;
    if (Number(d.descuento ?? 0) > 0) return { problema: 'la orden trae descuento: hacer la remisión a mano' };
  }
  if (destinos.size > 1) return { problema: 'la orden mezcla productos de bodegas distintas: hacer la remisión a mano' };
  const bodega = [...destinos][0].split('|')[0];
  const fp: Json[] = Array.isArray(o.lista_formas_pago) ? o.lista_formas_pago : [];
  if (!fp.length) return { problema: 'la orden no trae forma de pago' };
  const remision: Json = {
    idempotency_key: `torre-co-rv-${o.sucursal}-${o.id}`,
    action: 3,
    json_ref: JSON.stringify([{ sucursal: Number(o.sucursal), id: Number(o.id) }]),
    sucursal: Number(o.sucursal), bodega: CO_BODEGA_ID[bodega], centro_costos: Number(o.centro_costos ?? 1),
    fecha_entrega: String(o.fecha_entrega ?? '').slice(0, 10), divisa: 'COP', trm: 1,
    cliente: o.cliente, id_pais_cliente: Number(o.pais_cliente), id_provincia_cliente: Number(o.provincia_cliente),
    id_ciudad_cliente: Number(o.ciudad_cliente), direccion_cliente: o.direccion_cliente,
    articulo: det.map((d) => Number(d.articulo)), descripcion: det.map((d) => d.descripcion),
    cantidad: det.map((d) => Number(d.cantidad)), precio: det.map((d) => Number(d.p_venta)),
    t_forma_pago: fp.map((f) => Number(f.t_forma_pago)), valor_forma_pago: fp.map((f) => Number(f.valor)),
  };
  if (convenio) remision.convenio_dropshipping = convenio;
  return { remision };
}
// Solo la cuenta de Effi de Izana Vital/Tiendazentro (los ids de CO_ARTICULOS son de esa empresa en Effi).
const CO_CUENTA_ORDENES = 'IZANA_VITAL_CO';
const TOTAL_NO_CUADRA = 'total no cuadra';
async function remisionesColombia(cuenta: string, ahora = false): Promise<{ pausada: boolean }> {
  if (cuenta !== CO_CUENTA_ORDENES) return { pausada: false };
  const [cfg] = await tabla(`auto_config?cuenta=eq.${cuenta}&select=modo,creacion_habilitada`);
  if (!cfg || !((cfg.modo === 'automatico' || ahora) && cfg.creacion_habilitada === true)) return { pausada: false };
  const keys: { slug: string; api_key: string }[] = await rpc('effi_get_api_keys', {});
  const key = keys.find((k) => k.slug === cuenta)?.api_key;
  if (!key) return { pausada: false };
  const api = new Effi(key);
  const hoy = Date.now();
  const desde = new Date(hoy - 3 * DAY_MS).toISOString().slice(0, 10), hasta = new Date(hoy + 2 * DAY_MS).toISOString().slice(0, 10);
  const ordenes = (await api.todas('orden_v', { desde, hasta }, PAGINAS_REGLAS))
    .filter((o) => String(o.vigente) === '1' && !o.id_remision_v && Number(o.total) > 0)
    // Dos minutos de espera para que iComfly termine de subirla (fecha_trans leída igual que en guiasColombia).
    .filter((o) => hoy - Date.parse(`${String(o.fecha_trans).replace(' ', 'T')}Z`) > 2 * 60_000)
    .slice(0, MAX_CREAR);
  for (const o of ordenes) {
    if (!ahora && !(await sigueAutomatico(cuenta))) break;
    const doc = String(o.id_transaccion ?? o.id);
    // Solo las órdenes que sube iComfly («iComfly #…» en la observación); las hechas a mano en Effi no se tocan.
    if (!/icomfly/i.test(String(o.observacion ?? ''))) {
      await avisoUnaVez(cuenta, `Orden ${doc}: no es de iComfly, no se pasa sola a remisión (observación: «${String(o.observacion ?? '').replace(/<[^>]+>/g, ' ').slice(0, 80)}»)`);
      continue;
    }
    const { remision, problema } = planRemisionCo(o);
    if (!remision) { await avisoUnaVez(cuenta, `Orden ${doc}: ${problema}`); continue; }
    const ev = (ok: boolean | null, mensaje: string, datos: Json | null = null) =>
      rpc('auto_evento', { p_cuenta: cuenta, p_sucursal: null, p_id: null, p_paso: 'remision', p_ok: ok, p_mensaje: `Orden ${doc}: ${mensaje}`, p_datos: datos });
    const r = await api.post('remision_v', remision);
    if (!r.ok) {
      await avisoUnaVez(cuenta, `Orden ${doc}: Effi no dejó crear la remisión: ${r.respuesta?.mensaje ?? `HTTP ${r.status}`}`);
      continue;
    }
    const data = r.respuesta?.data as Json;
    const totalRem = Number(data?.total ?? NaN);
    // Seguro: si el total de la remisión no es el de la orden, se cobraría mal. Se pausa el agente, esa remisión nunca
    // recibe guía sola (guiasColombia lee este aviso) y no se hace ninguna guía en esta corrida.
    if (!(Math.abs(totalRem - Number(o.total)) <= 2)) {
      await ev(false, `remisión ${data?.id_transaccion ?? data?.id} [id=${data?.id}] ${TOTAL_NO_CUADRA}: quedó por ${totalRem} y la orden es por ${Number(o.total)}. Agente pausado; anular esa remisión en Effi`, { enviado: remision, respuesta: r.respuesta });
      await pausarCuenta(cuenta);
      return { pausada: true };
    }
    await ev(true, `remisión ${data?.id_transaccion ?? data?.id} creada desde ${remision.bodega === 4 ? 'Bodega Cali' : remision.bodega === 2 ? 'Bogotá' : 'Palmira'} por ${totalRem}`, { enviado: remision, respuesta: r.respuesta });
  }
  return { pausada: false };
}

async function guiasColombia(cuenta: string, ahora = false) {
  const [cfg] = await tabla(`auto_config?cuenta=eq.${cuenta}&select=modo,creacion_habilitada`);
  if (!cfg) return [];
  const crea = (cfg.modo === 'automatico' || ahora) && cfg.creacion_habilitada === true;
  if (!crea && cfg.modo !== 'simular') return [];
  const keys: { slug: string; api_key: string }[] = await rpc('effi_get_api_keys', {});
  const key = keys.find((k) => k.slug === cuenta)?.api_key;
  if (!key) return [];
  const api = new Effi(key);
  const [acc] = await tabla(`effi_accounts?slug=eq.${cuenta}&select=tz_offset_min`);
  const off = Number(acc?.tz_offset_min ?? -300);
  const hoyLocal = new Date(Date.now() + off * 60_000);
  const hoyStr = hoyLocal.toISOString().slice(0, 10);
  const dia = (n: number) => new Date(hoyLocal.getTime() + n * DAY_MS).toISOString().slice(0, 10);
  const hasta = dia(1);
  const reciente = dia(-CO_VENTANA_DIAS);

  const rems = (await api.todas('remision_v', { desde: dia(-10), hasta }, PAGINAS_REGLAS)).filter((r) => String(r.vigente) === '1');
  const ordenes = await api.todas('orden_v', { desde: dia(-10), hasta }, PAGINAS_REGLAS);
  const guias = await api.todas('guia_transporte', { desde: dia(-30), hasta }, PAGINAS_REGLAS);
  // Remisiones de órdenes del flujo viejo (LucidBot) no se tocan; las que hizo el agente desde órdenes de iComfly sí.
  // En la cuenta de Tiendazentro, las remisiones que el agente hizo desde órdenes de iComfly sí reciben guía.
  const deOrden = new Set(ordenes.filter((o) => o.id_remision_v
    && !(cuenta === CO_CUENTA_ORDENES && /icomfly/i.test(String(o.observacion ?? ''))))
    .map((o) => String(o.id_remision_v)));
  // Remisiones cuyo total no cuadró con la orden: nunca reciben guía sola.
  const malas = ((await tabla(`auto_eventos?cuenta=eq.${cuenta}&mensaje=ilike.*${encodeURIComponent(TOTAL_NO_CUADRA)}*&select=mensaje&order=id.desc&limit=500`).catch(() => [])) as Json[])
    .map((e) => String(e.mensaje));
  // Remisiones que alguna vez tuvieron guía (también anuladas): no se les vuelve a crear sola.
  const conGuia = new Set(guias.map((g) => String(g.id_ref)));
  const vigentes10 = guias.filter((g) => String(g.vigente) === '1' && !g.fecha_anular && String(g.fecha_envio ?? g.fecha_trans ?? '').slice(0, 10) >= dia(-10));
  const yaCel = new Map<string, string[]>();
  for (const g of vigentes10) { const t = telCo(g.telefonos_destinatario); if (t) yaCel.set(t, [...(yaCel.get(t) ?? []), String(g.id_transaccion)]); }

  const espera = (ahora ? ESPERA_GUIA_AHORA_MIN : ESPERA_GUIA_MIN) * 60_000;
  const cand = rems.filter((r) => !r.id_guia_transporte && String(r.fecha_trans).slice(0, 10) >= reciente
    && !deOrden.has(String(r.id)) && !conGuia.has(String(r.id))
    && !malas.some((msg) => msg.includes(`remisión ${r.id_transaccion} `) || msg.includes(`[id=${r.id}]`)));
  const desde6h = new Date(Date.now() - 6 * 3600_000).toISOString();
  const hechas: Json[] = [];
  // Remisiones de más de CO_VENTANA_DIAS sin guía: el agente ya no las toma. Se avisa una sola vez en el panel para que
  // no se queden quietas sin que nadie se entere (22-dic-2026, David: «hazlo todo»).
  const viejas = rems.filter((r) => !r.id_guia_transporte && String(r.fecha_trans).slice(0, 10) < reciente
    && !deOrden.has(String(r.id)) && !conGuia.has(String(r.id)));
  for (const r of viejas.slice(0, 20)) {
    const doc = String(r.id_transaccion ?? r.id);
    const msg = `Remisión ${doc}: lleva más de ${CO_VENTANA_DIAS} días sin guía y el agente ya no la toma. Hacerla a mano o anular la remisión`;
    const [ya] = await tabla(`auto_eventos?cuenta=eq.${cuenta}&mensaje=eq.${encodeURIComponent(msg)}&select=id&limit=1`).catch(() => [null]);
    if (!ya) await rpc('auto_evento', { p_cuenta: cuenta, p_sucursal: null, p_id: null, p_paso: 'guia', p_ok: false, p_mensaje: msg, p_datos: null });
  }
  for (const r of cand.slice(0, ahora ? MAX_GUIAS_AHORA : MAX_CREAR * 2)) {
    const doc = String(r.id_transaccion ?? r.id);
    const ev = (ok: boolean | null, mensaje: string, datos: Json | null = null) =>
      rpc('auto_evento', { p_cuenta: cuenta, p_sucursal: null, p_id: null, p_paso: 'guia', p_ok: ok, p_mensaje: `Remisión ${doc}: ${mensaje}`, p_datos: datos });
    // Una remisión recién subida espera unos minutos, por si alguien la está trabajando a mano.
    if (Date.now() - Date.parse(`${String(r.fecha_trans).replace(' ', 'T')}Z`) < espera) continue;
    const items: Json[] = Array.isArray(r.lista_detalles) ? r.lista_detalles : [];
    const fp = String(r.t_forma_pago ?? (r.lista_formas_pago ?? r.formas_pago ?? [{}])[0]?.t_forma_pago ?? '');
    const obs = normCo(r.observacion);
    const sinRecaudo = obs.includes('sin recaudo') || fp === '1';
    const bod = bodegaCo(String(r.convenio_dropshipping ?? '').trim(), String(r.nombre_bodega ?? ''), Array.isArray(r.lista_detalles) ? r.lista_detalles : []);
    const ciudad = String(r.nombre_ciudad ?? '');
    const c = normCo(ciudad);
    const cel = telCo(r.telefono_cliente);
    const total = Math.round(Number(r.total));
    const m: string[] = [];
    if (!items.length) m.push('remisión sin artículos');
    const prov = proveedorCo(items, String(r.convenio_dropshipping ?? '').trim(), String(r.nombre_bodega ?? ''));
    m.push(...prov);
    if (prov.length) { /* el resto de reglas del convenio se revisan cuando lo cambien */ }
    else if (!bod) m.push(`convenio ${r.convenio_dropshipping} sin bodega en las reglas`);
    else if (!bod.activa) m.push(`proveedor ${bod.nombre} desvinculado`);
    else if (bod.precios) {
      const arts = new Set(items.map((x) => String(x.articulo)));
      if (arts.size > 1) m.push('remisión con varios artículos');
      for (const a of arts) {
        if (!bod.precios[a]) m.push(`artículo ${a} sin precio oficial`);
        else if (!bod.precios[a].includes(total)) m.push(`precio $${total.toLocaleString('es-CO')} no es oficial`);
      }
    } else if (bod !== CO_CALI && String(r.estado_dropshipping ?? '') !== 'Aprobada') m.push(`dropshipping ${r.estado_dropshipping || 'sin estado'}: esperar a que ${bod.nombre} lo apruebe`);
    if (total <= 0) m.push('total en $0');
    if (!['1', '2'].includes(fp) && !obs.includes('sin recaudo')) m.push(`forma de pago ${fp || 'vacía'}: en Effi poner contra entrega (o «sin recaudo» si ya pagó)`);
    if (!sinRecaudo && obs.includes('pagad')) m.push('la observación dice pagado: confirmar si cobra al entregar');
    if (obs.includes('no guia')) m.push('la observación dice NO GUIA');
    if (!r.ciudad_cliente || c.includes('no reconocida')) m.push('ciudad no reconocida');
    const dir = String(r.direccion_cliente ?? '');
    // «Recoger en oficina Interrapidísimo»: la guía sale por Inter a la oficina del municipio, sin pedir número de casa
    // (22-dic-2026, David: «hazlo todo»). Así se hicieron a mano desde el 16-dic.
    const oficinaInter = normCo(dir).includes('interrapid');
    if (!oficinaInter) {
      if (CO_SOLO_OFICINA.has(c)) m.push(`${ciudad}: municipio que solo entrega en oficina`);
      else if (CO_A_VECES_OFICINA.has(c) && !direccionCompletaCo(dir)) m.push(`${ciudad}: a veces solo entrega en oficina y la dirección no está completa (falta calle y número, o manzana y casa)`);
    }
    if (CO_ZONAS_RIESGO.has(c)) m.push(`${ciudad}: zona con más de 30 % de devolución (PROFIX), confirmar con el cliente`);
    if (!oficinaInter && (dir.length < 12 || !/\d/.test(dir))) m.push('dirección incompleta');
    if (cel.length !== 10 || !cel.startsWith('3')) m.push('celular raro');
    if (yaCel.get(cel)?.length) m.push(`ya tiene guía reciente: ${yaCel.get(cel)!.join(', ')}`);
    const gemelas = rems.filter((x) => x.id !== r.id && telCo(x.telefono_cliente) === cel && String(x.fecha_trans).slice(0, 10) >= reciente)
      .map((x) => String(x.id_transaccion));
    if (cel && gemelas.length) m.push(`otra remisión reciente del mismo cel: ${gemelas.join(', ')}`);
    const otrasOrdenes = ordenes.filter((o) => String(o.vigente) === '1' && !o.id_remision_v && telCo(o.telefono_cliente) === cel).map((o) => String(o.id_transaccion));
    if (cel && otrasOrdenes.length) m.push(`orden pendiente del mismo cel: ${otrasOrdenes.join(', ')}`);

    const yaDicho = async () => ((await tabla(`auto_eventos?cuenta=eq.${cuenta}&creado_en=gte.${desde6h}&mensaje=like.${encodeURIComponent(`Remisión ${doc}:*`)}&select=id&limit=1`)) as Json[]).length > 0;
    if (m.length) {
      if (!(await yaDicho())) await ev(false, `a revisar, no se hace la guía: ${m.join('; ')}`);
      hechas.push({ remision: doc, ok: false, revisar: m });
      continue;
    }
    const t = oficinaInter ? (sinRecaudo ? CO_T.INTER_SR : CO_T.INTER) : transportadoraCo(ciudad, bod!, sinRecaudo);
    const contenido = (items.map((x) => `${Math.round(Number(x.cantidad))} * ${x.descripcion_original ?? x.descripcion}`).join(', ').toUpperCase() + '.').slice(0, 80);
    const guia: Json = {
      idempotency_key: `guia-${r.prefijo}-${r.id}`, sucursal: Number(r.sucursal) || 1,
      fecha_envio: hoyStr, fecha_entrega_esperada: entregaCo(hoyLocal, 3),
      transportadora: t.transportadora, t_servicio: t.t_servicio, t_forma_pago: t.t_forma_pago, ...(t.est_guia ? { est_guia: t.est_guia } : {}),
      recibe_sabado: 1, cant_paquetes: 1, peso_total: 1, volumen_total: 1,
      contenido, valor_declarado: Math.round(Number(r.total) * 100) / 100,
      t_trans_ref: [4], sucursal_ref: [Number(r.sucursal)], id_ref: [Number(r.id)],
      centro_costos: [Number(r.centro_costos) || 2], remitente: [bod!.remitente],
      destinatario: [Number(r.cliente)], id_pais_destinatario: [Number(r.pais_cliente)],
      id_provincia_destinatario: [Number(r.provincia_cliente)], id_ciudad_destinatario: [Number(r.ciudad_cliente)],
      direccion_destinatario: [dir],
      ...(t === CO_T.INTER || t === CO_T.INTER_SR ? { alto: 1, ancho: 1, largo: 1 } : {}),
    };
    const como =`${t.nombre} a ${ciudad}, ${sinRecaudo ? 'sin recaudo' : `cobra $${total.toLocaleString('es-CO')}`}, remitente ${bod!.nombre}`;
    if (!crea) {
      if (!(await yaDicho())) await ev(null, `Simulación: haría la guía por ${como}`, { enviado: guia });
      hechas.push({ remision: doc, ok: null, simulada: true, transportadora: t.nombre });
      continue;
    }
    if (!ahora && !(await sigueAutomatico(cuenta))) break;
    await ev(null, `${ahora ? 'Ejecutar ahora' : 'Automático'}: haciendo la guía por ${como}…`, { enviado: guia });
    let g = await api.post('guia_transporte', guia);
    let p = primeraGuia(g);
    let usada = t.nombre;
    // Si la transportadora rechaza la guía, se intenta con la siguiente (18-dic-2026, David: «si una transportadora
    // rechaza el envío se intenta con otra»). Orden: la elegida → Envía → Inter → Servientrega, sin repetir.
    // Solo se prueba otra transportadora si fue un rechazo claro (la guía salió anulada, o un 4xx de datos/cobertura).
    // Un 5xx, un timeout, un 401 o un 429 pueden haber creado la guía igual: ahí no se reintenta, para no pagar dos guías.
    const rechazoClaro = (x: { ok: boolean; status: number }, q: Json | undefined) =>
      (x.ok && !!q && String(q.vigente) === '0') || (x.status >= 400 && x.status < 500 && ![401, 403, 408, 409, 429].includes(x.status));
    if (fallaGuia(g, p) && !rechazoClaro(g, p)) {
      await ev(false, `${t.nombre} respondió con error (${detalleGuia(g, p)}). No se reintentó con otra transportadora: revisar en Effi si la guía se creó`, { enviado: guia, respuesta: g.respuesta, status: g.status });
      hechas.push({ remision: doc, ok: false });
      continue;
    }
    if (fallaGuia(g, p) && oficinaInter) {
      // El cliente pidió recoger en oficina de Inter: otra transportadora no sirve. Se le pregunta al cliente.
      await ev(false, `Inter no aceptó la guía a la oficina de ${ciudad} (${detalleGuia(g, p)}): preguntarle al cliente si recibe en casa o en la oficina de otro municipio`, { enviado: guia, respuesta: g.respuesta, status: g.status });
      hechas.push({ remision: doc, ok: false });
      continue;
    }
    if (fallaGuia(g, p)) {
      const rechazos = [`${t.nombre}: ${detalleGuia(g, p)}`];
      const orden = sinRecaudo ? [CO_T.ENVIA_SR, CO_T.INTER_SR] : [CO_T.ENVIA, CO_T.INTER, CO_T.SERVIENTREGA];
      for (const alt of orden.filter((x) => x.transportadora !== t.transportadora)) {
        await ev(null, `${t.nombre} rechazó la guía; probando por ${alt.nombre}…`);
        const intento: Json = { ...guia, idempotency_key: `guia-${r.prefijo}-${r.id}-t${alt.transportadora}`,
          transportadora: alt.transportadora, t_servicio: alt.t_servicio, t_forma_pago: alt.t_forma_pago };
        delete intento.est_guia;
        if (alt.est_guia) intento.est_guia = alt.est_guia;
        if (alt === CO_T.INTER || alt === CO_T.INTER_SR) Object.assign(intento, { alto: 1, ancho: 1, largo: 1 });
        g = await api.post('guia_transporte', intento);
        p = primeraGuia(g);
        if (!fallaGuia(g, p)) { usada = `${alt.nombre} (después de que ${t.nombre} la rechazó)`; break; }
        rechazos.push(`${alt.nombre}: ${detalleGuia(g, p)}`);
        if (!rechazoClaro(g, p)) { rechazos.push('error sin respuesta clara: se paró aquí, revisar en Effi si la guía se creó'); break; }
      }
      if (fallaGuia(g, p)) {
        await ev(false, `Ninguna transportadora aceptó la guía (${rechazos.join(' | ')}). Revisar dirección o cobertura`, { enviado: guia, respuesta: g.respuesta, status: g.status });
        hechas.push({ remision: doc, ok: false });
        continue;
      }
    }
    if (cel) yaCel.set(cel, [...(yaCel.get(cel) ?? []), String(p?.id_transaccion ?? '')]);
    const flete = Number(p?.valor_flete ?? 0);
    if (flete > CO_FLETE_MAX) {
      await ev(false, `Guía ${p?.guia ?? ''} creada con flete $${flete.toLocaleString('es-CO')} (más de $30.000): no se anuló, David decide`, { respuesta: g.respuesta });
    } else {
      await ev(true, `Guía ${p?.guia ?? ''} creada por ${usada}${flete ? ` (flete $${flete.toLocaleString('es-CO')})` : ''}`, { respuesta: g.respuesta });
    }
    hechas.push({ remision: doc, ok: true, guia: p?.guia });
  }
  return hechas;
}

// País de cada cuenta (ISO-2), para las reglas que dependen del país y no del nombre de la cuenta.
const PAIS_DE: Record<string, string> = {};
async function cargarPais(cuenta: string) {
  if (PAIS_DE[cuenta] === undefined) PAIS_DE[cuenta] = String((await tabla(`effi_accounts?slug=eq.${cuenta}&select=pais`))[0]?.pais ?? '');
  return PAIS_DE[cuenta];
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { ok: false, mensaje: 'Solo POST' });
  const token = req.headers.get('x-sync-token') || '';
  if (!token || !(await rpc('effi_check_sync_token', { p_token: token }))) return json(401, { ok: false, mensaje: 'Token inválido' });
  const url = new URL(req.url);
  const cuenta = url.searchParams.get('cuenta') ?? '';
  if (!/^[A-Z0-9_]+$/.test(cuenta)) return json(400, { ok: false, mensaje: 'Falta cuenta' });
  await cargarPais(cuenta);
  const crearParam = url.searchParams.get('crear');
  if (crearParam) {
    const [suc, id] = crearParam.split('-').map(Number);
    if (!suc || !id) return json(400, { ok: false, mensaje: 'crear=sucursal-id' });
    try {
      return json(200, { ok: true, resultado: await crear(cuenta, suc, id) });
    } catch (e) {
      await rpc('auto_evento', { p_cuenta: cuenta, p_sucursal: suc, p_id: id, p_paso: 'fin', p_ok: false, p_mensaje: `Falla inesperada: ${String(e)}` }).catch(() => {});
      await rpc('auto_resultado', { p_cuenta: cuenta, p_sucursal: suc, p_id: id, p_estado: 'error', p_motivo: `Falla inesperada: ${String(e)}`, p_resultado: { paso: 'inesperado' } }).catch(() => {});
      return json(500, { ok: false, mensaje: String(e) });
    }
  }
  // Corrida del horario: una a la vez por país; responde de una vez y trabaja en segundo plano.
  if (!(await rpc('auto_candado', { p_cuenta: cuenta, p_segundos: 360 }))) return json(200, { ok: true, omitida: 'otra corrida en curso' });
  const ahora = url.searchParams.get('ahora') === '1';
  const soloGuias = url.searchParams.get('solo') === 'guias';
  const salto = Number(url.searchParams.get('salto') ?? 0);
  const tarea = (async () => {
    let seguir = false;
    try {
      if (soloGuias) {
        // Tandas de 10 (regla del dueño) con una pausa entre tandas, hasta acabar o hasta ~100 s; si quedan, se sigue
        // en otra llamada. Una tanda sin ninguna guía creada detiene todo (para no insistir en algo que Effi rechaza).
        const inicio = Date.now();
        while (true) {
          const hechas = await (PAIS_DE[cuenta] === 'CO' ? guiasColombia(cuenta, true) : guiasPendientes(cuenta, true));
          if (hechas.length < MAX_GUIAS_AHORA || !hechas.some((h) => h.ok)) break;
          if (Date.now() - inicio > 100_000) { seguir = salto < 20; break; }
          await sleep(3000);
        }
      } else {
        // Si la parte de órdenes falla (p. ej. Effi pide esperar), las guías de las remisiones hechas se hacen igual.
        // En Colombia convertir solo guarda el plan (vigilancia del panel); la remisión la hace remisionesColombia.
        try { await convertir(cuenta, ahora); }
        catch (e) { await rpc('auto_error_conversion', { p_cuenta: cuenta, p_error: String(e) }).catch(() => {}); }
        if (PAIS_DE[cuenta] === 'CO') {
          let pausada = false;
          try { pausada = (await remisionesColombia(cuenta, ahora)).pausada; }
          catch (e) { await rpc('auto_error_conversion', { p_cuenta: cuenta, p_error: String(e) }).catch(() => {}); }
          if (!pausada) await guiasColombia(cuenta, ahora);
        } else await guiasPendientes(cuenta, ahora);
      }
    } catch (e) {
      await rpc('auto_error_conversion', { p_cuenta: cuenta, p_error: String(e) }).catch(() => {});
    } finally {
      await rpc('auto_soltar', { p_cuenta: cuenta }).catch(() => {});
    }
    if (seguir) {
      await fetch(`${SUPABASE_URL}/functions/v1/auto-convertir?cuenta=${cuenta}&ahora=1&solo=guias&salto=${salto + 1}`, {
        method: 'POST', headers: { 'x-sync-token': token, 'Content-Type': 'application/json' }, body: '{}',
      }).catch(() => {});
    }
  })();
  // @ts-ignore EdgeRuntime existe en Supabase Edge Functions
  EdgeRuntime.waitUntil(tarea);
  return json(202, { ok: true, mensaje: 'Corrida iniciada' });
});
