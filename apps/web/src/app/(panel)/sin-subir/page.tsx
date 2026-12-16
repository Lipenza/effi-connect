import { createClient, exigirModulo } from "@/lib/supabase/server";
import { dinero, entero, fechaHora, haceCuanto } from "@/lib/formato";
import { infoCuenta } from "@/lib/paises";
import { Kpi, Panel, TablaScroll, Vacio } from "@/components/ui";

// 📤 Pedidos sin subir: pedidos confirmados en iComfly que todavía no llegaron a Effi, con el motivo del envío automático.
// Los trae auto-vigilancia?sinsubir=1 cada 10 minutos con herramientas de lectura del Conector IA de cada tienda.

type Tienda = { id: number; nombre: string; cuenta: string; ultimo_ok: string | null; ultimo_error: string | null };
type Pedido = {
  tienda_id: number; pedido_id: number; numero: string | null; cliente: string | null; telefono: string | null;
  ciudad: string | null; departamento: string | null; producto: string | null; cantidad: number | null; total: number | null;
  recaudo: string | null; creado_en: string | null; asistente: string | null; motivo: string | null;
};

export const dynamic = "force-dynamic";

const horas = (iso: string | null) => (iso ? (Date.now() - Date.parse(iso)) / 3600_000 : 0);
const esperaTxt = (h: number) => (h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} d`);
const CODIGOS: Record<string, string> = {
  requerimiento_humano: "El chat pidió un asesor (ver 🙋 Requiere humano): no sale solo hasta que alguien lo atienda.",
};
const limpiar = (m: string | null) => { const t = (m ?? "").replace(/^Effi:\s*/, "").trim(); return CODIGOS[t] ?? t; };

function estado(p: Pedido): { txt: string; color: string } {
  switch (p.asistente) {
    case "failed": return { txt: "Falló al subir", color: "text-red" };
    case "skipped": return { txt: "Lo saltó el asistente", color: "text-amber" };
    case "pending": case "validating": case "dispatching": return { txt: "En la fila del envío automático", color: "text-muted" };
    case "cancelled": return { txt: "Cancelado en el envío automático", color: "text-amber" };
    case null: case undefined: case "": return { txt: "Nunca entró al envío automático", color: "text-amber" };
    default: return { txt: p.asistente, color: "text-muted" };
  }
}

export default async function SinSubirPage() {
  await exigirModulo("guias");
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("sinsubir_lista");
  const d = (data ?? { tiendas: [], pedidos: [] }) as { tiendas: Tienda[]; pedidos: Pedido[] };
  const pedidos = [...d.pedidos].sort((a, b) => horas(b.creado_en) - horas(a.creado_en));

  // Aviso: el mismo motivo de falla en 2 o más pedidos de una tienda suele ser un problema de configuración, no del pedido.
  const avisos: { tienda: string; motivo: string; n: number }[] = [];
  for (const t of d.tiendas) {
    const cuenta = new Map<string, number>();
    for (const p of pedidos) if (p.tienda_id === t.id && p.asistente === "failed" && p.motivo) cuenta.set(limpiar(p.motivo), (cuenta.get(limpiar(p.motivo)) ?? 0) + 1);
    for (const [motivo, n] of cuenta) if (n >= 2) avisos.push({ tienda: t.nombre, motivo, n });
  }

  return (
    <>
      <div className="pt-8 mb-6">
        <h1 className="font-display text-3xl sm:text-4xl font-semibold tracking-tight">📤 Pedidos sin subir</h1>
        <p className="text-sm text-muted mt-1.5">
          Pedidos confirmados en iComfly que todavía no llegaron a Effi, con el motivo. Se revisa cada 10 minutos. Para subirlos, ábrelos en Pedidos de iComfly (con una sola tienda marcada) y envíalos con Effi: aquí desaparecen en la siguiente revisión. Amarillo después de 6 horas, rojo después de 12.
        </p>
      </div>
      {error && <p className="text-sm text-red mb-4">{error.message}</p>}

      {avisos.map((a) => (
        <div key={a.tienda + a.motivo} className="card p-4 mb-3 border border-red/50">
          <div className="text-sm font-semibold text-red">🚨 {a.tienda}: {entero(a.n)} pedidos fallaron por lo mismo</div>
          <div className="text-sm mt-1">{a.motivo}</div>
          <div className="text-xs text-muted mt-1">Cuando varios fallan igual, casi siempre es algo de la configuración (bodega, conexión con Effi) y no del pedido. Mientras no se arregle, los pedidos nuevos tampoco van a subir solos.</div>
        </div>
      ))}

      {d.tiendas.length > 0 && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
          {d.tiendas.map((t) => {
            const ps = pedidos.filter((p) => p.tienda_id === t.id);
            const rojos = ps.filter((p) => horas(p.creado_en) > 12).length;
            const amarillos = ps.filter((p) => horas(p.creado_en) > 6).length;
            const plata = ps.reduce((s, p) => s + (Number(p.total) || 0), 0);
            return (
              <Kpi
                key={t.id}
                etiqueta={`${infoCuenta(t.cuenta).bandera} ${t.nombre}`}
                valor={ps.length ? `${entero(ps.length)} sin subir` : "Todo subió"}
                nota={t.ultimo_error ? `⚠️ No se pudo leer: ${t.ultimo_error}` : `${ps.length ? `${dinero(plata, t.cuenta)} · ${entero(rojos)} con más de 12 h · ` : ""}revisado ${haceCuanto(t.ultimo_ok)}`}
                semaforo={t.ultimo_error ? "naranja" : rojos ? "rojo" : amarillos || ps.length ? "naranja" : "verde"}
              />
            );
          })}
        </div>
      )}

      {d.tiendas.length === 0 && (
        <div className="card p-6 mb-3">
          <Vacio>Todavía no hay tiendas de iComfly conectadas. Se conectan en 🙋 Requiere humano.</Vacio>
        </div>
      )}

      {d.tiendas.map((t) => {
        const ps = pedidos.filter((p) => p.tienda_id === t.id);
        return (
          <Panel key={t.id} titulo={`${infoCuenta(t.cuenta).bandera} ${t.nombre}`} detalle={`${entero(ps.length)} pedidos`} className="mb-3"
            accion={<a href="https://www.icomfly.com/admin/pedidos" target="_blank" rel="noreferrer" className="text-xs text-blue hover:underline">Abrir Pedidos en iComfly ↗</a>}>
            {ps.length === 0 ? <Vacio>Todos los pedidos confirmados de esta tienda ya están en Effi. 👌</Vacio> : (
              <TablaScroll>
                <thead><tr><th>Pedido</th><th>Cliente</th><th>Ciudad</th><th>Producto</th><th className="text-right">Valor</th><th>Por qué no subió</th><th className="text-right">Creado</th><th className="text-right">Esperando</th></tr></thead>
                <tbody>
                  {ps.map((p) => {
                    const h = horas(p.creado_en);
                    const e = estado(p);
                    return (
                      <tr key={p.pedido_id}>
                        <td className="font-mono font-semibold">{p.numero ?? p.pedido_id}</td>
                        <td>
                          <div className="font-medium">{p.cliente ?? "—"}</div>
                          <div className="font-mono text-xs text-muted">{p.telefono ?? ""}</div>
                        </td>
                        <td className="text-sm">{p.ciudad ?? "—"}<div className="text-xs text-muted">{p.departamento ?? ""}</div></td>
                        <td className="text-sm"><div className="w-48 whitespace-normal">{p.producto ?? "—"}{p.cantidad && p.cantidad > 1 ? <span className="text-muted"> × {p.cantidad}</span> : null}</div></td>
                        <td className="text-right num">{p.total != null ? dinero(p.total, t.cuenta) : "—"}</td>
                        <td className="text-sm">
                          <div className="w-72 whitespace-normal">
                            <div className={`font-semibold ${e.color}`}>{e.txt}</div>
                            {p.motivo && <div className="text-xs text-muted mt-0.5">{limpiar(p.motivo)}</div>}
                          </div>
                        </td>
                        <td className="text-right text-muted">{fechaHora(p.creado_en)}</td>
                        <td className={`text-right num ${h > 12 ? "text-red font-semibold" : h > 6 ? "text-amber" : "text-muted"}`}>{p.creado_en ? esperaTxt(h) : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </TablaScroll>
            )}
          </Panel>
        );
      })}
    </>
  );
}
