// auto-vigilancia: la Torre vigila las órdenes de venta (primero Guatemala). No crea nada en Effi.
//
// POST /functions/v1/auto-vigilancia         (cabecera x-sync-token, el mismo de effi-sync) → cron cada 2 minutos
// POST /functions/v1/auto-vigilancia?mes=1   → cron cada hora: trae todo el mes en curso (para los totales del mes)
// POST /functions/v1/auto-vigilancia?cuenta=TIENDA_CO → solo esa cuenta (lo usa effi-webhook)
// POST /functions/v1/auto-vigilancia?despacho=1 → cron cada 30 min: guías de los últimos 5 días de todas las cuentas,
//   para ⏱ Despacho (si ya están en una relación de despacho). Solo lee.
// POST /functions/v1/auto-vigilancia?humano=1 → cron cada 5 min: chats de iComfly con «Requerimiento humano» de cada
//   tienda conectada (herramienta de lectura listar_conversaciones_recientes del Conector IA). Solo lee.
//
// Por cada cuenta con modo distinto de "apagado" en auto_config: trae de Effi las órdenes de venta y las
// remisiones de venta creadas en los últimos 3 días y las reenvía crudas a Postgres (rpc auto_ingest), que
// cruza cada orden con su remisión y su guía. Las reglas y los estados se calculan en auto_lista.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const EFFI_API = 'https://effi.com.co/api';
const DIAS = 3;
const MIN_GAP_MS = 550;
const DAY_MS = 86_400_000;

async function rpc(fn: string, body: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`supabase ${fn} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function tabla(path: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  });
  if (!res.ok) throw new Error(`supabase ${path.split('?')[0]} HTTP ${res.status}`);
  return res.json();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Todas las páginas de un recurso en el rango, como respuestas crudas (sin parsear las filas).
async function traer(key: string, recurso: string, desde: string, hasta: string, extra: Record<string, string> = {}): Promise<string[]> {
  const paginas: string[] = [];
  for (let pagina = 1, total = 1; pagina <= total && pagina <= 40; pagina++) {
    if (pagina > 1) await sleep(MIN_GAP_MS);
    const qs = new URLSearchParams({ ...extra, desde, hasta, por_pagina: '100', pagina: String(pagina) });
    const res = await fetch(`${EFFI_API}/${recurso}?${qs}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    });
    const raw = await res.text();
    if (!res.ok || !/^\s*\{\s*"ok"\s*:\s*true/.test(raw)) {
      throw new Error(`${recurso} HTTP ${res.status}: ${raw.match(/"mensaje"\s*:\s*"([^"]*)"/)?.[1] ?? raw.slice(0, 120)}`);
    }
    total = Number(raw.match(/"total_paginas"\s*:\s*(\d+)/)?.[1] ?? 1);
    paginas.push(raw);
  }
  return paginas;
}

// solo: una sola cuenta (la que avisó un webhook); sin él, todas las que no estén apagadas.
async function correr(mes: boolean, solo: string | null = null) {
  const filtro = solo ? `&cuenta=eq.${encodeURIComponent(solo)}` : '';
  const config: { cuenta: string; modo: string }[] = await tabla(`auto_config?select=cuenta,modo&modo=neq.apagado${filtro}`);
  if (!config.length) return { cuentas: 0 };
  const keys: { slug: string; api_key: string }[] = await rpc('effi_get_api_keys', '{}');
  const cuentas: { slug: string; tz_offset_min: number }[] = await tabla('effi_accounts?select=slug,tz_offset_min');
  const resumen: Record<string, unknown> = {};

  await Promise.all(config.map(async ({ cuenta }) => {
    try {
      const key = keys.find((k) => k.slug === cuenta)?.api_key;
      if (!key) throw new Error('Sin API key');
      const off = cuentas.find((c) => c.slug === cuenta)?.tz_offset_min ?? 0;
      // Fechas en la hora de la empresa (formato de los filtros de Effi). Effi toma "hasta=AAAA-MM-DD" como las
      // 00:00 de ese día, así que se pide hasta mañana para incluir las órdenes de hoy.
      const hoy = new Date(Date.now() + off * 60_000);
      const dia = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      const manana = hoy.getTime() + DAY_MS;
      // El mes va por semanas (Ecuador hace unas 8.000 órdenes al mes y cada tramo admite 40 páginas de 100); con cada
      // semana se traen las remisiones de 3 días más, para cruzar las órdenes que se remisionaron al día siguiente.
      const tramos: [number, number][] = [];
      if (mes) {
        for (let d = Date.parse(`${hoy.toISOString().slice(0, 8)}01`); d < manana; d += 7 * DAY_MS) tramos.push([d, Math.min(d + 7 * DAY_MS, manana)]);
      } else {
        tramos.push([hoy.getTime() - DIAS * DAY_MS, manana]);
      }
      let n = 0;
      for (const [d, h] of tramos) {
        const ordenes = await traer(key, 'orden_v', dia(d), dia(h));
        await sleep(MIN_GAP_MS);
        const remisiones = await traer(key, 'remision_v', dia(d), dia(Math.min(h + 3 * DAY_MS, manana)));
        n += await rpc(
          'auto_ingest',
          `{"p_cuenta":${JSON.stringify(cuenta)},"p_ordenes":[${ordenes.join(',')}],"p_remisiones":[${remisiones.join(',')}]}`,
        );
        await sleep(MIN_GAP_MS);
      }
      resumen[cuenta] = { cambios: n, tramos: tramos.length };
    } catch (e) {
      resumen[cuenta] = { error: String(e) };
      await rpc('auto_error', JSON.stringify({ p_cuenta: cuenta, p_error: String(e) })).catch(() => {});
    }
  }));
  return resumen;
}

// ⏱ Despacho: guías vigentes de los últimos 5 días de cada cuenta con API key (relación de despacho sí o no).
async function despacho() {
  const keys: { slug: string; api_key: string }[] = await rpc('effi_get_api_keys', '{}');
  const cuentas: { slug: string; tz_offset_min: number }[] = await tabla('effi_accounts?select=slug,tz_offset_min');
  const resumen: Record<string, unknown> = { inicio: new Date().toISOString(), cuentas: keys.map((k) => k.slug) };
  // Deja rastro al empezar y tras cada cuenta: si el trabajo se corta por tiempo, se ve hasta dónde llegó.
  const marcar = () => rpc('vigia_registrar', JSON.stringify({ p_tipo: 'despacho', p_resumen: resumen })).catch(() => {});
  await marcar();
  for (const { slug, api_key } of keys) {
    resumen[slug] = { en_curso: new Date().toISOString() };
    try {
      const off = cuentas.find((c) => c.slug === slug)?.tz_offset_min ?? 0;
      const hoy = Date.now() + off * 60_000;
      const dia = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      const paginas = await traer(api_key, 'guia_transporte', dia(hoy - 5 * DAY_MS), dia(hoy + DAY_MS), { vigente: '1' });
      resumen[slug] = await rpc('despacho_ingest', `{"p_cuenta":${JSON.stringify(slug)},"p_paginas":[${paginas.join(',')}]}`);
    } catch (e) {
      resumen[slug] = { error: String(e).slice(0, 200) };
    }
    await marcar();
    await sleep(MIN_GAP_MS);
  }
  resumen.fin = new Date().toISOString();
  return resumen;
}

// 🙋 Requiere humano: una llamada JSON-RPC a la herramienta de LECTURA del Conector IA de iComfly.
async function mcpLeer(url: string, token: string, args: Record<string, unknown>, herramienta = 'listar_conversaciones_recientes') {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: herramienta, arguments: args } }),
  });
  let raw = await res.text();
  if (!res.ok) throw new Error(`iComfly HTTP ${res.status}`);
  // Si responde como stream, el JSON va en la línea «data:».
  if (/^\s*(event|data):/m.test(raw)) raw = raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('');
  const r = JSON.parse(raw);
  const texto = r?.result?.content?.[0]?.text ?? '';
  if (r?.error || r?.result?.isError) throw new Error(String(r?.error?.message ?? texto).slice(0, 200));
  return JSON.parse(texto);
}

async function humano() {
  const tiendas: { id: number; nombre: string; conector_url: string; token: string }[] = await rpc('icomfly_tiendas_con_token', '{}');
  const resumen: Record<string, unknown> = {};
  for (const t of tiendas) {
    try {
      const chats: unknown[] = [];
      let siguiente: string | undefined;
      for (let i = 0; i < 10; i++) {
        const d = await mcpLeer(t.conector_url, t.token, { solo: 'requerimiento_humano', limite: 100, ...(siguiente ? { siguiente } : {}) });
        // Si iComfly cambia la respuesta, que quede como error y no como «nadie esperando».
        if (!Array.isArray(d?.conversaciones)) throw new Error('iComfly respondió sin la lista de conversaciones');
        chats.push(...d.conversaciones);
        if (!d?.hay_mas || !d?.siguiente) break;
        siguiente = d.siguiente;
      }
      resumen[t.nombre] = await rpc('humano_ingest', JSON.stringify({ p_tienda: t.id, p_chats: chats }));
    } catch (e) {
      resumen[t.nombre] = { error: String(e).slice(0, 200) };
      await rpc('humano_ingest', JSON.stringify({ p_tienda: t.id, p_chats: [], p_error: String(e) })).catch(() => {});
    }
  }
  return resumen;
}

// 📤 Pedidos sin subir: confirmados en iComfly que no llegaron a Effi, con el motivo del envío automático. Solo lee.
async function sinSubir() {
  const tiendas: { id: number; nombre: string; conector_url: string; token: string }[] = await rpc('icomfly_tiendas_con_token', '{}');
  const resumen: Record<string, unknown> = {};
  for (const t of tiendas) {
    try {
      const pedidos: Record<string, unknown>[] = [];
      for (let pagina = 1; pagina <= 5; pagina++) {
        const d = await mcpLeer(t.conector_url, t.token, { excluir_ya_en_effi: true, limite: 100, pagina }, 'pedidos_por_despachar');
        // Si iComfly cambia la respuesta, que quede como error y no como «todo subió».
        if (!Array.isArray(d?.pedidos)) throw new Error('iComfly respondió sin la lista de pedidos');
        pedidos.push(...d.pedidos);
        if (pagina >= (d.paginas ?? 1)) break;
      }
      // El motivo sale de la fila del envío automático (solo de los que entraron).
      const ids = pedidos.filter((x) => x.en_fila_asistente).map((x) => x.id);
      const motivo = new Map<number, string>();
      for (let i = 0; i < ids.length; i += 50) {
        const c = await mcpLeer(t.conector_url, t.token, { order_ids: ids.slice(i, i + 50).join(','), limit: 100 }, 'ver_cola_envio_automatico');
        for (const f of (Array.isArray(c?.queue) ? c.queue : []) as Record<string, any>[]) {
          const m = f.failure_reason ?? f.llm_validation_result?.reason ?? null;
          if (m && !motivo.has(f.order_id)) motivo.set(f.order_id, String(m));
        }
      }
      const filas = pedidos.map((x) => ({ ...x, motivo: motivo.get(x.id as number) ?? null }));
      resumen[t.nombre] = await rpc('sinsubir_ingest', JSON.stringify({ p_tienda: t.id, p_pedidos: filas }));
    } catch (e) {
      resumen[t.nombre] = { error: String(e).slice(0, 200) };
      await rpc('sinsubir_ingest', JSON.stringify({ p_tienda: t.id, p_pedidos: [], p_error: String(e) })).catch(() => {});
    }
  }
  return resumen;
}

// 💬 Chats de las novedades pendientes: lo que el cliente habló en iComfly desde que llegó la novedad. Solo lee.
const QUIEN_MCP: Record<string, string> = { customer: 'cliente', bot: 'bot', admin: 'equipo', agent: 'equipo', user: 'equipo' };
async function novedadChats() {
  const pend: { cuenta: string; empresa: number; id: number; desde: string; telefono: string | null; tiendas: number[] }[] =
    await rpc('novedad_chat_pendientes', '{}');
  const tiendas: { id: number; nombre: string; conector_url: string; token: string }[] = await rpc('icomfly_tiendas_con_token', '{}');
  const filas: unknown[] = [];
  let errores = 0;
  // Un mismo teléfono puede tener varias novedades: se lee una vez por tienda.
  const cache = new Map<string, { content?: string; sender_type?: string; created_at?: string }[] | null>();
  for (const n of pend) {
    const tel = (n.telefono ?? '').match(/\d{7,}/)?.[0] ?? '';
    if (!tel) continue;
    // iComfly se entera de la novedad por el rastreo y suele escribirle al cliente antes de que Effi la registre.
    const desde = Date.parse(n.desde) - 36 * 3600_000;
    let mejor: { tienda: { id: number; nombre: string }; msgs: { de: string; texto: string; en: string }[] } | null = null;
    for (const tid of n.tiendas) {
      const t = tiendas.find((x) => x.id === tid);
      if (!t) continue;
      const k = `${tid}|${tel}`;
      if (!cache.has(k)) {
        try {
          const d = await mcpLeer(t.conector_url, t.token, { telefono: tel, limite: 40 }, 'ver_conversacion_whatsapp');
          cache.set(k, Array.isArray(d?.mensajes) ? d.mensajes : []);
        } catch { cache.set(k, null); errores++; }
      }
      const todos = cache.get(k) ?? [];
      const msgs = todos
        .filter((m) => m.created_at && Date.parse(m.created_at) >= desde && (m.content ?? '').trim())
        .map((m) => ({ de: QUIEN_MCP[m.sender_type ?? ''] ?? (m.sender_type ?? ''), texto: String(m.content).slice(0, 500), en: m.created_at! }))
        .slice(-15);
      if (msgs.length && (!mejor || msgs.at(-1)!.en > mejor.msgs.at(-1)!.en)) mejor = { tienda: t, msgs };
    }
    const ultCliente = mejor?.msgs.filter((m) => m.de === 'cliente').at(-1)?.en ?? null;
    filas.push({ cuenta: n.cuenta, empresa: n.empresa, id: n.id, tienda_id: mejor?.tienda.id ?? null, tienda: mejor?.tienda.nombre ?? null,
      telefono: tel, mensajes: mejor?.msgs ?? [], cliente_ultimo_en: ultCliente });
  }
  const guardadas = filas.length ? await rpc('novedad_chat_guardar', JSON.stringify({ p_filas: filas })) : 0;
  return { novedades: pend.length, guardadas, errores };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { ok: false, mensaje: 'Solo POST' });
  const token = req.headers.get('x-sync-token') || '';
  if (!token || !(await rpc('effi_check_sync_token', JSON.stringify({ p_token: token })))) {
    return json(401, { ok: false, mensaje: 'Token inválido' });
  }
  if (new URL(req.url).searchParams.get('sinsubir') === '1') {
    const r = await sinSubir().catch((e) => ({ error: String(e).slice(0, 300) }));
    await rpc('vigia_registrar', JSON.stringify({ p_tipo: 'sinsubir', p_resumen: r })).catch(() => {});
    return json(200, { ok: true, resumen: r });
  }
  if (new URL(req.url).searchParams.get('novchat') === '1') {
    const r = await novedadChats().catch((e) => ({ error: String(e).slice(0, 300) }));
    await rpc('vigia_registrar', JSON.stringify({ p_tipo: 'novchat', p_resumen: r })).catch(() => {});
    return json(200, { ok: true, resumen: r });
  }
  if (new URL(req.url).searchParams.get('humano') === '1') {
    const r = await humano().catch((e) => ({ error: String(e).slice(0, 300) }));
    await rpc('vigia_registrar', JSON.stringify({ p_tipo: 'humano', p_resumen: r })).catch(() => {});
    return json(200, { ok: true, resumen: r });
  }
  if (new URL(req.url).searchParams.get('despacho') === '1') {
    // @ts-ignore EdgeRuntime existe en Supabase Edge Functions
    EdgeRuntime.waitUntil(despacho()
      .catch((e) => ({ error: String(e).slice(0, 300) }))
      .then((r) => rpc('vigia_registrar', JSON.stringify({ p_tipo: 'despacho', p_resumen: r })))
      .catch((e) => console.error('despacho', e)));
    return json(202, { ok: true, mensaje: 'Despacho' });
  }
  // El mes completo tarda más que una petición normal: responde de una vez y trabaja en segundo plano.
  if (new URL(req.url).searchParams.get('mes') === '1') {
    // @ts-ignore EdgeRuntime existe en Supabase Edge Functions
    EdgeRuntime.waitUntil(correr(true).catch(() => {}));
    return json(202, { ok: true, mensaje: 'Mes en curso' });
  }
  const solo = (new URL(req.url).searchParams.get('cuenta') || '').toUpperCase();
  return json(200, { ok: true, resumen: await correr(false, /^[A-Z0-9_]{3,32}$/.test(solo) ? solo : null) });
});
