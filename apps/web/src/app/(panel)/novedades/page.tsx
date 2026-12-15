import Link from "next/link";
import { createClient, exigirModulo } from "@/lib/supabase/server";
import { hoyBogota, leerFiltros, rpcArgs, sumarDias } from "@/lib/filtros";
import { entero, pct } from "@/lib/formato";
import { infoCuenta, type Semaforo } from "@/lib/paises";
import { Encabezado } from "@/components/encabezado";
import { Barra, Chip, Kpi, Panel, TablaScroll, Vacio } from "@/components/ui";
import { ReglasModo } from "@/components/novedades-reglas";
import { NovedadesBandeja, type FilaNovedad, type Medidores, type Solucion } from "@/components/novedades-bandeja";

type Fila = { cuenta: string; novedad: string; transportadora: string; guias: number; recuperadas: number; devueltas: number; abiertas: number };

const agrupar = (filas: Fila[], clave: (f: Fila) => string) => {
  const m = new Map<string, { k: string; cuenta: string; guias: number; recuperadas: number; devueltas: number; abiertas: number }>();
  for (const f of filas) {
    const k = clave(f);
    const o = m.get(k) ?? { k, cuenta: f.cuenta, guias: 0, recuperadas: 0, devueltas: 0, abiertas: 0 };
    o.guias += Number(f.guias);
    o.recuperadas += Number(f.recuperadas);
    o.devueltas += Number(f.devueltas);
    o.abiertas += Number(f.abiertas);
    m.set(k, o);
  }
  return [...m.values()].sort((a, b) => b.guias - a.guias);
};

type QF = {
  cuenta: string; novedad: string; transportadora: string; guias: number; cerradas: number; entregadas: number; devueltas: number;
  cerradas_1: number; entregadas_1: number; cerradas_2: number; entregadas_2: number;
  cerradas_contesto: number; entregadas_contesto: number; cerradas_sin_llamada: number; entregadas_sin_llamada: number;
  dias_a_entrega: number | null;
};
const tasa = (e: number, c: number) => (Number(c) > 0 ? Number(e) / Number(c) : null);
const MIN_CERRADAS = 8;
// Lo que sugiere el histórico: se reintenta si se entrega la mitad o más, se devuelve si se entrega 20 % o menos.
function sugerencia(q: QF): { texto: string; s: Semaforo } {
  const r = tasa(q.entregadas, q.cerradas);
  if (r == null || Number(q.cerradas) < MIN_CERRADAS) return { texto: "Pocos datos", s: "nada" };
  const r2 = tasa(q.entregadas_2, q.cerradas_2);
  const segunda = r2 != null && Number(q.cerradas_2) >= 5 && r2 <= 0.2 ? " · 2.ª vez: devolver" : "";
  if (r >= 0.5) return { texto: `🔁 Reintentar${segunda}`, s: "verde" };
  if (r <= 0.2) return { texto: "↩️ Devolver", s: "rojo" };
  return { texto: `📞 Llamar antes${segunda}`, s: "naranja" };
}
const pctN = (e: number, c: number) => (Number(c) > 0 ? `${pct(Number(e) / Number(c))} (${entero(c)})` : "—");

type Senales = {
  total: number; con_historial: number; reparto_mismo_dia: number; sin_reparto_mismo_dia: number; en_bloque: number;
  entregadas: number; devueltas: number;
  por_hora: { hora: number | null; n: number }[]; estado_previo: { estado: string; n: number }[];
  por_transportadora: { transportadora: string; n: number; sin_reparto: number; en_bloque: number; entregadas: number; devueltas: number }[];
  por_ciudad: { ciudad: string; n: number; sin_reparto: number; en_bloque: number }[];
};

type Reglas = {
  modo: string | null; es_owner: boolean;
  decisiones: { guia: string; nombre_novedad: string; transportadora: string; ciudad: string; regla: string; accion: string; modo: string;
    nombre_solucion: string | null; detalle: string | null; sin_reparto: boolean; creado_en: string; envio_estado: string | null; envio_mensaje: string | null }[];
};
const REGLA_TXT: Record<string, string> = { rehusa_primera: "«Se rehúsa» (1.ª vez)", segunda_novedad: "Segunda novedad" };

// Recuperación por transportadora: verde ≥ 30 %, amarillo ≥ 15 % (skill effi-dashboard).
const semRecuperacion = (v: number | null): Semaforo => (v == null ? "nada" : v >= 0.3 ? "verde" : v >= 0.15 ? "naranja" : "rojo");

// Dos vistas: la bandeja para solucionar (por defecto, con los medidores de hoy) y el análisis del periodo.
function Vistas({ vista, c }: { vista: "bandeja" | "analisis"; c: string }) {
  const tab = (on: boolean) => `rounded-lg px-3.5 py-1.5 text-sm font-semibold transition-colors ${on ? "bg-blue/25 text-text" : "text-muted hover:text-text"}`;
  return (
    <div className="inline-flex rounded-xl border border-line bg-tint/[0.02] p-0.5 mb-4">
      <Link href={`/novedades?c=${c}`} className={tab(vista === "bandeja")}>📞 Bandeja</Link>
      <Link href={`/novedades?c=${c}&vista=analisis`} className={tab(vista === "analisis")}>📊 Análisis</Link>
    </div>
  );
}

export default async function NovedadesPage({ searchParams }: PageProps<"/novedades">) {
  const u = await exigirModulo("novedades");
  const sp = await searchParams;
  const vista = sp.vista === "analisis" ? "analisis" : "bandeja";
  const hoy = hoyBogota();
  const f = leerFiltros(vista === "bandeja" && typeof sp.d !== "string" ? { ...sp, d: hoy, h: hoy } : sp);
  const cuenta = f.cuentas?.[0] ?? "TIENDA_CO";
  const supabase = await createClient();

  if (vista === "bandeja") {
    const [b, s, m] = await Promise.all([
      supabase.rpc("novedades_bandeja", { p_cuentas: [cuenta] }),
      supabase.from("novedad_soluciones").select("cuenta,transportadora_efficommerce,id_solucion,nombre_solucion,pide_entrega,veces").eq("cuenta", cuenta),
      supabase.rpc("novedades_medidores", { p_cuentas: [cuenta], p_desde: f.desde, p_hasta: f.hasta }),
    ]);
    return (
      <>
        <Encabezado titulo="⚠️ Novedades" subtitulo="Las novedades que requieren solución de la tienda llegan solas. Se llama al cliente y la solución se envía a Effi desde cada línea. El calendario cambia los medidores." f={f} />
        <Vistas vista="bandeja" c={cuenta} />
        {(b.error || m.error) && <p className="text-sm text-red mb-4">{b.error?.message ?? m.error?.message}</p>}
        <NovedadesBandeja key={`${cuenta}|${f.desde}|${f.hasta}`} cuenta={cuenta} desde={f.desde} hasta={f.hasta}
          filas={(b.data ?? []) as FilaNovedad[]} soluciones={(s.data ?? []) as Solucion[]} medidores={(m.data ?? null) as Medidores | null}
          verEquipo={u.rol === "owner" || u.rol === "socio"} email={u.email} />
      </>
    );
  }

  const [{ data, error }, { data: qfData, error: qfError }, { data: senData }, { data: regData }, { data: runReglas }, { data: runChats }] = await Promise.all([
    supabase.rpc("kpi_novedades", rpcArgs(f)),
    supabase.rpc("novedades_que_funciona", { p_cuentas: f.cuentas, p_desde: sumarDias(hoy, -90), p_hasta: hoy }),
    supabase.rpc("novedades_senales_rehusa", { p_cuentas: f.cuentas, p_dias: 90 }),
    supabase.rpc("novedad_reglas_ver", { p_cuenta: cuenta }),
    supabase.rpc("vigia_ultima", { p_tipo: "reglas" }),
    supabase.rpc("vigia_ultima", { p_tipo: "novchat" }),
  ]);
  const corrida = (r: unknown) => { const x = r as { en: string; resumen: unknown } | null; return x ? `${new Date(x.en).toLocaleTimeString("es-CO", { timeZone: "America/Bogota", hour: "numeric", minute: "2-digit" })} ${JSON.stringify(x.resumen)}` : "sin registro"; };
  const reg = regData as Reglas | null;
  const sen = senData as Senales | null;
  const qf = ((qfData ?? []) as QF[]).filter((q) => Number(q.guias) >= 3);
  const filas = (data ?? []) as Fila[];
  const total = filas.reduce((a, r) => a + Number(r.guias), 0);
  const rec = filas.reduce((a, r) => a + Number(r.recuperadas), 0);
  const dev = filas.reduce((a, r) => a + Number(r.devueltas), 0);
  const abiertas = filas.reduce((a, r) => a + Number(r.abiertas), 0);
  const porTipo = agrupar(filas, (r) => r.novedad);
  const porTransp = agrupar(filas, (r) => `${r.cuenta}|${r.transportadora}`);

  return (
    <>
      <Encabezado titulo="⚠️ Novedades" subtitulo="Novedades que requieren solución de la tienda, creadas en el periodo. Recuperada = la guía terminó entregada." f={f} />
      <Vistas vista="analisis" c={cuenta} />
      {error && <p className="text-sm text-red mb-4">{error.message}</p>}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi acento etiqueta="Guías con novedad" valor={entero(total)} />
        <Kpi etiqueta="Recuperadas" valor={entero(rec)} nota={`${pct(total ? rec / total : null)} de recuperación`} semaforo={semRecuperacion(total ? rec / total : null)} />
        <Kpi etiqueta="Terminaron en devolución" valor={entero(dev)} nota={pct(total ? dev / total : null)} />
        <Kpi etiqueta="Aún abiertas" valor={entero(abiertas)} nota="por gestionar o en camino" />
      </div>

      <div className="grid xl:grid-cols-2 gap-3 mt-3">
        <Panel titulo="Por tipo de novedad" detalle="Ordenado por número de guías">
          {porTipo.length ? (
            <TablaScroll>
              <thead><tr><th>Novedad</th><th className="text-right">Guías</th><th>Peso</th><th className="text-right">Recuperadas</th><th className="text-right">Devueltas</th><th className="text-right">% recup.</th></tr></thead>
              <tbody>
                {porTipo.slice(0, 30).map((t) => {
                  const r = t.guias ? t.recuperadas / t.guias : null;
                  return (
                    <tr key={t.k}>
                      <td className="max-w-[18rem] truncate" title={t.k}>{t.k}</td>
                      <td className="text-right num">{entero(t.guias)}</td>
                      <td><Barra valor={t.guias / (porTipo[0]?.guias || 1)} /></td>
                      <td className="text-right num">{entero(t.recuperadas)}</td>
                      <td className="text-right num">{entero(t.devueltas)}</td>
                      <td className="text-right"><Chip s={semRecuperacion(r)}>{pct(r)}</Chip></td>
                    </tr>
                  );
                })}
              </tbody>
            </TablaScroll>
          ) : <Vacio>Sin novedades en este periodo (o aún se están cargando).</Vacio>}
        </Panel>

        <Panel titulo="Por transportadora" detalle="Recuperación: verde ≥ 30 %, amarillo ≥ 15 %">
          {porTransp.length ? (
            <TablaScroll>
              <thead><tr><th>País</th><th>Transportadora</th><th className="text-right">Guías</th><th className="text-right">Recuperadas</th><th className="text-right">Devueltas</th><th className="text-right">Abiertas</th><th className="text-right">% recup.</th></tr></thead>
              <tbody>
                {porTransp.map((t) => {
                  const r = t.guias ? t.recuperadas / t.guias : null;
                  return (
                    <tr key={t.k}>
                      <td>{infoCuenta(t.cuenta).bandera}</td>
                      <td className="font-medium">{t.k.split("|")[1]}</td>
                      <td className="text-right num">{entero(t.guias)}</td>
                      <td className="text-right num">{entero(t.recuperadas)}</td>
                      <td className="text-right num">{entero(t.devueltas)}</td>
                      <td className="text-right num text-muted">{entero(t.abiertas)}</td>
                      <td className="text-right"><Chip s={semRecuperacion(r)}>{pct(r)}</Chip></td>
                    </tr>
                  );
                })}
              </tbody>
            </TablaScroll>
          ) : <Vacio>Sin datos.</Vacio>}
        </Panel>
      </div>

      {reg && (
        <Panel titulo="🤖 Reglas automáticas" className="mt-3"
          detalle="Cada 15 min. «Se rehúsa» la primera vez → nuevo intento con los datos de la guía (si no salió a reparto, queda marcada para reclamarle a la transportadora). Si vuelve a rehusarse → la llama la asesora desde la bandeja. Otra segunda novedad de la misma guía → devolver, salvo dirección y «coordinar la entrega», que maneja iComfly con el cliente. Lo demás sigue en la bandeja."
          accion={reg.es_owner ? <ReglasModo cuenta={cuenta} modo={reg.modo ?? "apagado"} /> : <Chip s="nada">{reg.modo ?? "apagado"}</Chip>}>
          {reg.es_owner && (
            <p className="text-[11px] text-muted mb-2">Última revisión de reglas: {corrida(runReglas)} · Última lectura de chats de iComfly: {corrida(runChats)}</p>
          )}
          {reg.decisiones.length ? (
            <TablaScroll>
              <thead><tr><th>Cuándo</th><th>Guía</th><th>Regla</th><th>Acción</th><th>Solución en Effi</th><th>Transportadora</th><th>Ciudad</th><th>Resultado</th></tr></thead>
              <tbody>{reg.decisiones.map((d) => (
                <tr key={`${d.guia}|${d.modo}|${d.creado_en}`}>
                  <td className="text-muted text-xs">{new Date(d.creado_en).toLocaleString("es-CO", { timeZone: "America/Bogota", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</td>
                  <td className="font-mono text-xs">{d.guia}</td>
                  <td>{REGLA_TXT[d.regla] ?? d.regla}{d.sin_reparto && <span className="ml-1 text-xs text-amber" title="Llegó directo de «En tránsito»: no salió a reparto">· sin reparto, reclamar</span>}</td>
                  <td>{d.accion === "reintentar" ? "🔁 Nuevo intento" : "↩️ Devolver"}</td>
                  <td className="text-sm">{d.nombre_solucion ?? "—"}</td>
                  <td className="text-muted">{d.transportadora}</td>
                  <td className="text-muted">{d.ciudad}</td>
                  <td className="text-sm">{d.detalle ? <span className="text-amber">⚠️ {d.detalle}</span>
                    : d.modo === "vista_previa" ? <span className="text-muted">Vista previa: no se envió</span>
                    : d.envio_estado === "enviada" ? <span className="text-green">✓ Enviada a Effi</span>
                    : d.envio_estado === "error" ? <span className="text-red">✗ {d.envio_mensaje}</span>
                    : "Enviando…"}</td>
                </tr>
              ))}</tbody>
            </TablaScroll>
          ) : <Vacio>Todavía no hay novedades que cumplan las reglas. Se revisa cada 15 minutos.</Vacio>}
        </Panel>
      )}

      <Panel titulo="🧭 Qué funciona: reintentar o devolver" className="mt-3"
        detalle={`Últimos 90 días, por tipo de novedad y transportadora. «Se entrega» cuenta solo guías ya cerradas (entre paréntesis, cuántas). Sugerencia con ${MIN_CERRADAS} o más cerradas: reintentar si se entrega el 50 % o más, devolver si se entrega el 20 % o menos, si no llamar antes. Ojo: mide en qué terminó la guía, no si se reintentó o se dejó vencer; los cortes de 50 % y 20 % son una propuesta. «Cliente contestó» se llena cuando las asesoras registren las llamadas en la bandeja.`}>
        {qfError && <p className="text-sm text-red mb-2">{qfError.message}</p>}
        {qf.length ? (
          <TablaScroll>
            <thead><tr>
              <th>Novedad</th><th>Transportadora</th><th className="text-right">Guías</th><th className="text-right">Se entrega</th>
              <th className="text-right">1.ª novedad</th><th className="text-right">2.ª o más</th><th className="text-right">Cliente contestó</th>
              <th className="text-right">Sin llamada</th><th className="text-right">Días a entrega</th><th>Sugerencia</th>
            </tr></thead>
            <tbody>
              {qf.slice(0, 40).map((q) => {
                const sg = sugerencia(q);
                return (
                  <tr key={`${q.cuenta}|${q.novedad}|${q.transportadora}`}>
                    <td className="max-w-[16rem] truncate" title={q.novedad}>{q.novedad}</td>
                    <td className="text-muted">{q.transportadora}</td>
                    <td className="text-right num">{entero(q.guias)}</td>
                    <td className="text-right"><Chip s={semRecuperacion(tasa(q.entregadas, q.cerradas))}>{pctN(q.entregadas, q.cerradas)}</Chip></td>
                    <td className="text-right num text-muted">{pctN(q.entregadas_1, q.cerradas_1)}</td>
                    <td className="text-right num text-muted">{pctN(q.entregadas_2, q.cerradas_2)}</td>
                    <td className="text-right num text-muted">{pctN(q.entregadas_contesto, q.cerradas_contesto)}</td>
                    <td className="text-right num text-muted">{pctN(q.entregadas_sin_llamada, q.cerradas_sin_llamada)}</td>
                    <td className="text-right num text-muted">{q.dias_a_entrega ?? "—"}</td>
                    <td><Chip s={sg.s}>{sg.texto}</Chip></td>
                  </tr>
                );
              })}
            </tbody>
          </TablaScroll>
        ) : <Vacio>Sin novedades cerradas en los últimos 90 días.</Vacio>}
      </Panel>

      {sen && sen.total > 0 && (
        <Panel titulo="🕵️ «Se rehúsa a recibir»: señales de visita falsa" className="mt-3"
          detalle="Últimos 90 días, una vez por guía. Sin reparto ese día = la guía no pasó por «reparto» en las 14 h antes de la novedad. En bloque = 3 o más iguales, misma transportadora y ciudad, en menos de 10 minutos.">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
            <Kpi etiqueta="Guías «se rehúsa»" valor={entero(sen.total)} nota={`${entero(sen.con_historial)} con historial de estados`} />
            <Kpi etiqueta="Sin reparto ese día" valor={entero(sen.sin_reparto_mismo_dia)} nota={pct(sen.con_historial ? sen.sin_reparto_mismo_dia / sen.con_historial : null)} />
            <Kpi etiqueta="Reportadas en bloque" valor={entero(sen.en_bloque)} nota={pct(sen.total ? sen.en_bloque / sen.total : null)} />
            <Kpi etiqueta="Entregadas después" valor={entero(sen.entregadas)} nota={`${entero(sen.devueltas)} devueltas`} />
          </div>
          <div className="grid xl:grid-cols-3 gap-3">
            <TablaScroll>
              <thead><tr><th>Transportadora</th><th className="text-right">Guías</th><th className="text-right">Sin reparto</th><th className="text-right">En bloque</th><th className="text-right">Entregadas</th></tr></thead>
              <tbody>{sen.por_transportadora.map((r) => (
                <tr key={r.transportadora}><td>{r.transportadora}</td><td className="text-right num">{entero(r.n)}</td><td className="text-right num">{entero(r.sin_reparto)}</td><td className="text-right num">{entero(r.en_bloque)}</td><td className="text-right num">{entero(r.entregadas)}</td></tr>
              ))}</tbody>
            </TablaScroll>
            <TablaScroll>
              <thead><tr><th>Ciudad</th><th className="text-right">Guías</th><th className="text-right">Sin reparto</th><th className="text-right">En bloque</th></tr></thead>
              <tbody>{sen.por_ciudad.map((r) => (
                <tr key={r.ciudad}><td>{r.ciudad}</td><td className="text-right num">{entero(r.n)}</td><td className="text-right num">{entero(r.sin_reparto)}</td><td className="text-right num">{entero(r.en_bloque)}</td></tr>
              ))}</tbody>
            </TablaScroll>
            <div className="space-y-3">
              <TablaScroll>
                <thead><tr><th>Estado justo antes</th><th className="text-right">Guías</th></tr></thead>
                <tbody>{sen.estado_previo.map((r) => (<tr key={r.estado}><td>{r.estado}</td><td className="text-right num">{entero(r.n)}</td></tr>))}</tbody>
              </TablaScroll>
              <TablaScroll>
                <thead><tr><th>Hora del reporte</th><th className="text-right">Guías</th></tr></thead>
                <tbody>{sen.por_hora.map((r) => (<tr key={String(r.hora)}><td>{r.hora == null ? "—" : `${r.hora}:00`}</td><td className="text-right num">{entero(r.n)}</td></tr>))}</tbody>
              </TablaScroll>
            </div>
          </div>
        </Panel>
      )}
    </>
  );
}
