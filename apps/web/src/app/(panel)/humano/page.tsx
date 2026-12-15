import { createClient, exigirModulo } from "@/lib/supabase/server";
import { entero, fechaHora, haceCuanto } from "@/lib/formato";
import { infoCuenta, ordenCuenta } from "@/lib/paises";
import { Kpi, Panel, TablaScroll, Vacio } from "@/components/ui";
import { HumanoConectar, HumanoQuitar } from "@/components/humano-conectar";

// 🙋 Requiere humano: chats de iComfly con la marca «Requerimiento humano» (el bot pidió un asesor), por tienda.
// Los trae auto-vigilancia?humano=1 cada 5 minutos con la herramienta de lectura del Conector IA de cada tienda.

type Tienda = { id: number; nombre: string; cuenta: string; conector_url: string | null; ultimo_ok: string | null; ultimo_error: string | null };
type Chat = {
  tienda_id: number; chat_id: number; telefono: string | null; nombre: string | null; plataforma: string | null;
  motivo: string | null; tipo: string | null; marcado_en: string | null; ultimo_mensaje: string | null; ultimo_de: string | null;
  ultimo_en: string | null; pendiente: boolean | null; bot_apagado: boolean | null;
};

const horas = (iso: string | null) => (iso ? (Date.now() - Date.parse(iso)) / 3600_000 : 0);
const esperaTxt = (h: number) => (h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} d`);
const QUIEN: Record<string, string> = { customer: "Cliente", bot: "Bot", admin: "Equipo", agent: "Equipo" };

export default async function HumanoPage() {
  await exigirModulo("oficina");
  const supabase = await createClient();
  const [{ data, error }, { data: cuentasData }] = await Promise.all([
    supabase.rpc("humano_lista"),
    supabase.from("effi_accounts").select("slug").eq("activa", true).eq("tipo", "tienda"),
  ]);
  const d = (data ?? { tiendas: [], chats: [], es_owner: false }) as { tiendas: Tienda[]; chats: Chat[]; es_owner: boolean };
  const cuentas = (cuentasData ?? []).map((c) => c.slug as string).sort((a, b) => ordenCuenta(a) - ordenCuenta(b));
  const tiendas = d.tiendas;
  const chats = [...d.chats].sort((a, b) => horas(b.marcado_en) - horas(a.marcado_en));

  return (
    <>
      <div className="pt-8 mb-6">
        <h1 className="font-display text-3xl sm:text-4xl font-semibold tracking-tight">🙋 Requiere humano</h1>
        <p className="text-sm text-muted mt-1.5">
          Chats de iComfly en los que el bot pidió un asesor («Requerimiento humano»), con el motivo y cuánto llevan esperando. Se revisa cada 5 minutos. Para cerrarlos, atiende el chat en iComfly y quítale la marca: aquí desaparece en la siguiente revisión.
        </p>
      </div>
      {error && <p className="text-sm text-red mb-4">{error.message}</p>}

      {tiendas.length > 0 && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
          {tiendas.map((t) => {
            const cs = chats.filter((c) => c.tienda_id === t.id);
            const viejos = cs.filter((c) => horas(c.marcado_en) > 2).length;
            return (
              <Kpi
                key={t.id}
                etiqueta={`${infoCuenta(t.cuenta).bandera} ${t.nombre}`}
                valor={cs.length ? `${entero(cs.length)} esperando` : "Nadie esperando"}
                nota={t.ultimo_error ? `⚠️ No se pudo leer: ${t.ultimo_error}` : `${entero(viejos)} con más de 2 h · revisado ${haceCuanto(t.ultimo_ok)}`}
                semaforo={t.ultimo_error ? "naranja" : viejos ? "rojo" : cs.length ? "naranja" : "verde"}
              />
            );
          })}
        </div>
      )}

      {tiendas.length === 0 && (
        <div className="card p-6 mb-3">
          <Vacio>{d.es_owner ? "Conecta la primera tienda de iComfly para ver aquí los chats que piden asesor." : "El dueño todavía no ha conectado ninguna tienda de iComfly."}</Vacio>
        </div>
      )}

      {tiendas.map((t) => {
        const cs = chats.filter((c) => c.tienda_id === t.id);
        return (
          <Panel key={t.id} titulo={`${infoCuenta(t.cuenta).bandera} ${t.nombre}`} detalle={`${entero(cs.length)} chats`} className="mb-3"
            accion={<div className="flex items-center gap-3">
              <a href="https://www.icomfly.com/admin/chats" target="_blank" rel="noreferrer" className="text-xs text-blue hover:underline">Abrir Chats en iComfly ↗</a>
              {d.es_owner && <HumanoQuitar id={t.id} nombre={t.nombre} />}
            </div>}>
            {cs.length === 0 ? <Vacio>Nadie pidió asesor en esta tienda. 👌</Vacio> : (
              <TablaScroll>
                <thead><tr><th>Cliente</th><th>Teléfono</th><th>Motivo</th><th>Último mensaje</th><th className="text-right">Marcado</th><th className="text-right">Esperando</th></tr></thead>
                <tbody>
                  {cs.map((c) => {
                    const h = horas(c.marcado_en);
                    return (
                      <tr key={c.chat_id}>
                        <td className="font-medium">{c.nombre ?? "—"}{c.bot_apagado && <span className="ml-1.5 text-xs text-amber" title="La respuesta automática está apagada en este chat">· bot apagado</span>}</td>
                        <td className="font-mono text-xs">{c.telefono ?? "—"}</td>
                        <td className="text-sm max-w-md whitespace-normal">{c.motivo ?? "—"}</td>
                        <td className="text-sm text-muted max-w-xs whitespace-normal">
                          {c.ultimo_mensaje ? <><span className="text-xs">{QUIEN[c.ultimo_de ?? ""] ?? c.ultimo_de}:</span> {c.ultimo_mensaje}</> : "—"}
                        </td>
                        <td className="text-right text-muted">{fechaHora(c.marcado_en)}</td>
                        <td className={`text-right num ${h > 6 ? "text-red font-semibold" : h > 2 ? "text-amber" : "text-muted"}`}>{c.marcado_en ? esperaTxt(h) : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </TablaScroll>
            )}
          </Panel>
        );
      })}

      {d.es_owner && (
        <div className="mt-6">
          <HumanoConectar cuentas={cuentas} />
        </div>
      )}
    </>
  );
}
