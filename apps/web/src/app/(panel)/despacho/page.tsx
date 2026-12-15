import { createClient, exigirModulo } from "@/lib/supabase/server";
import { leerFiltros } from "@/lib/filtros";
import { entero, fechaHora, haceCuanto } from "@/lib/formato";
import { infoCuenta, ordenCuenta } from "@/lib/paises";
import { Encabezado } from "@/components/encabezado";
import { Kpi, Panel, TablaScroll, Vacio } from "@/components/ui";

// ⏱ Despacho: si cada bodega o proveedor ya metió sus guías en una relación de despacho (la lista que firma la
// transportadora al recoger). Los datos los trae auto-vigilancia?despacho=1 cada 30 minutos desde Effi (solo lectura).

type Guia = {
  cuenta: string; id_transaccion: string | null; guia: string | null; transportadora: string | null; despacha: string | null;
  ciudad: string | null; departamento: string | null; destinatario: string | null; creada: string; estado: string | null;
  est: number | null; relacion: string | null; relacion_empresa: string | null; relacion_vista_en: string | null;
  revisada_en: string; tz: number;
};

const LIMITE_HORAS = 24;

// Horas desde que se creó la guía, sin contar los domingos (hora local de la cuenta).
function horasHabiles(desdeIso: string, hastaMs: number, tzMin: number) {
  let t = Date.parse(desdeIso);
  let horas = 0;
  while (t < hastaMs) {
    const paso = Math.min(3600_000, hastaMs - t);
    if (new Date(t + tzMin * 60_000).getUTCDay() !== 0) horas += paso / 3600_000;
    t += paso;
  }
  return horas;
}

const diaLocal = (iso: string, tzMin: number) => new Date(Date.parse(iso) + tzMin * 60_000).toISOString().slice(0, 10);
const horasTxt = (h: number) => (h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(h < 10 ? 1 : 0).replace(".", ",")} h`);

export default async function DespachoPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await exigirModulo("guias");
  const sp = await searchParams;
  // «Todos» quita el parámetro c: sin él se ven todas las cuentas (leerFiltros pondría una por defecto).
  const c = typeof sp.c === "string" && /^[A-Z0-9_]+$/.test(sp.c) ? sp.c : null;
  const supabase = await createClient();
  const [{ data, error }, { data: corrida }] = await Promise.all([
    supabase.rpc("despacho_lista", { p_dias: 7 }),
    supabase.rpc("vigia_ultima", { p_tipo: "despacho" }),
  ]);
  const ultima = corrida as { en: string; resumen: Record<string, unknown> } | null;
  const fallas: [string, unknown][] = !ultima ? [] : typeof ultima.resumen?.error === "string"
    ? [["revisión", { error: ultima.resumen.error }]]
    : Object.entries(ultima.resumen ?? {}).filter(([, v]) => v && typeof v === "object" && ("error" in (v as object) || "en_curso" in (v as object)))
      .map(([c, v]) => [c, "en_curso" in (v as object) ? { error: "se cortó a mitad de la revisión" } : v] as [string, unknown]);
  const ahora = Date.now();
  const todas = ((data ?? []) as Guia[]).filter((g) => !c || g.cuenta === c);

  const pendiente = (g: Guia) => !g.relacion && (g.est == null || g.est <= 1);
  const enAlarma = todas
    .filter(pendiente)
    .map((g) => ({ g, horas: horasHabiles(g.creada, ahora, g.tz) }))
    .filter((x) => x.horas > LIMITE_HORAS)
    .sort((a, b) => b.horas - a.horas);

  const cuentas = [...new Set(todas.map((g) => g.cuenta))].sort((a, b) => ordenCuenta(a) - ordenCuenta(b));
  const revisada = todas.reduce<string | null>((m, g) => (!m || g.revisada_en > m ? g.revisada_en : m), null);

  // Resumen por cuenta y por quién despacha (bodega o proveedor).
  const grupos = new Map<string, Guia[]>();
  for (const g of todas) {
    const k = `${g.cuenta}|${g.despacha ?? "Sin remitente"}`;
    grupos.set(k, [...(grupos.get(k) ?? []), g]);
  }
  const filas = [...grupos.entries()].map(([k, gs]) => {
    const [cuenta, despacha] = k.split("|");
    const medidas = gs.filter((g) => g.relacion_vista_en).map((g) => (Date.parse(g.relacion_vista_en!) - Date.parse(g.creada)) / 3600_000);
    const mismoDia = gs.filter((g) => g.relacion_vista_en && diaLocal(g.relacion_vista_en, g.tz) === diaLocal(g.creada, g.tz)).length;
    return {
      cuenta, despacha, total: gs.length,
      con: gs.filter((g) => g.relacion).length,
      sin: gs.filter(pendiente).length,
      alarma: enAlarma.filter((x) => x.g.cuenta === cuenta && (x.g.despacha ?? "Sin remitente") === despacha).length,
      promedio: medidas.length ? medidas.reduce((a, b) => a + b, 0) / medidas.length : null,
      medidas: medidas.length, mismoDia,
    };
  }).sort((a, b) => b.alarma - a.alarma || ordenCuenta(a.cuenta) - ordenCuenta(b.cuenta) || b.total - a.total);

  return (
    <>
      <Encabezado
        titulo="⏱ Despacho"
        subtitulo={`Guías de los últimos 7 días y si ya están en una relación de despacho, por bodega o proveedor. Alarma: más de ${LIMITE_HORAS} h sin relación (sin contar domingos). Se revisa en Effi cada 30 min · última ${haceCuanto(revisada)}.`}
        f={leerFiltros(sp)}
        conFechas={false}
        varios
      />
      {error && <p className="text-sm text-red mb-4">{error.message}</p>}
      {ultima && (
        <p className="text-xs text-muted mb-2">Última revisión {haceCuanto(ultima.en)}: {JSON.stringify(ultima.resumen).slice(0, 400)}</p>
      )}
      {fallas.length > 0 && (
        <p className="text-sm text-amber mb-4">⚠️ La última revisión ({haceCuanto(ultima?.en)}) no pudo leer: {fallas.map(([c, v]) => `${c}: ${String((v as { error: unknown }).error)}`).join(" · ")}</p>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
        {cuentas.map((c) => {
          const gs = todas.filter((g) => g.cuenta === c);
          const alarma = enAlarma.filter((x) => x.g.cuenta === c).length;
          return (
            <Kpi
              key={c}
              etiqueta={`${infoCuenta(c).bandera} ${infoCuenta(c).nombre}`}
              valor={alarma ? `${entero(alarma)} en alarma` : "Al día"}
              nota={`${entero(gs.length)} guías · ${entero(gs.filter((g) => g.relacion).length)} con relación · ${entero(gs.filter(pendiente).length)} esperando`}
              semaforo={alarma ? "rojo" : "verde"}
            />
          );
        })}
      </div>

      {!error && todas.length === 0 && (
        <div className="card p-6 mb-3"><Vacio>Todavía no hay datos: la primera revisión llega en menos de 30 minutos.</Vacio></div>
      )}

      <Panel titulo={`🚨 Más de ${LIMITE_HORAS} h sin relación de despacho`} detalle={`${entero(enAlarma.length)} guías`} className="mb-3">
        {enAlarma.length === 0 ? (
          <Vacio>{todas.length ? "Ninguna guía atrasada: todas las bodegas y proveedores van al día. 👌" : "Esperando la primera revisión."}</Vacio>
        ) : (
          <TablaScroll>
            <thead><tr><th>Tienda</th><th>Despacha</th><th>Guía</th><th>Transportadora</th><th>Destino</th><th className="text-right">Creada</th><th className="text-right">Sin relación</th></tr></thead>
            <tbody>
              {enAlarma.map(({ g, horas }) => (
                <tr key={`${g.cuenta}-${g.id_transaccion}-${g.guia}`}>
                  <td>{infoCuenta(g.cuenta).bandera} {infoCuenta(g.cuenta).nombre}</td>
                  <td className="font-medium">{g.despacha ?? "—"}</td>
                  <td className="font-mono text-xs">{g.guia ?? g.id_transaccion ?? "—"}</td>
                  <td className="text-muted">{g.transportadora ?? "—"}</td>
                  <td className="text-muted">{[g.ciudad, g.departamento].filter(Boolean).join(", ") || "—"}</td>
                  <td className="text-right text-muted">{fechaHora(g.creada)}</td>
                  <td className={`text-right num ${horas > 48 ? "text-red" : "text-amber"}`}>{horasTxt(horas)}</td>
                </tr>
              ))}
            </tbody>
          </TablaScroll>
        )}
      </Panel>

      <Panel titulo="Por bodega o proveedor" detalle="últimos 7 días" className="mb-3">
        {filas.length === 0 ? <Vacio>Sin guías en estos días.</Vacio> : (
          <TablaScroll>
            <thead><tr><th>Tienda</th><th>Despacha</th><th className="text-right">Guías</th><th className="text-right">Con relación</th><th className="text-right">Esperando</th><th className="text-right">En alarma</th><th className="text-right">Guía → relación</th><th className="text-right">Mismo día</th></tr></thead>
            <tbody>
              {filas.map((r) => (
                <tr key={`${r.cuenta}-${r.despacha}`}>
                  <td>{infoCuenta(r.cuenta).bandera} {infoCuenta(r.cuenta).nombre}</td>
                  <td className="font-medium">{r.despacha}</td>
                  <td className="text-right num">{entero(r.total)}</td>
                  <td className="text-right num">{entero(r.con)}</td>
                  <td className="text-right num text-muted">{entero(r.sin)}</td>
                  <td className={`text-right num ${r.alarma ? "text-red font-semibold" : "text-muted"}`}>{entero(r.alarma)}</td>
                  <td className="text-right num text-muted">{r.promedio == null ? "—" : `${horasTxt(r.promedio)} (${entero(r.medidas)})`}</td>
                  <td className="text-right num text-muted">{r.medidas ? `${Math.round((100 * r.mismoDia) / r.medidas)} %` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </TablaScroll>
        )}
        <p className="text-xs text-muted mt-3">
          «Guía → relación» es el promedio de horas entre que se crea la guía y que la vemos en una relación de despacho (se mide desde hoy, entre paréntesis cuántas guías ya se midieron). «Esperando» son las guías sin relación que la transportadora todavía no ha recogido.
        </p>
      </Panel>
    </>
  );
}
