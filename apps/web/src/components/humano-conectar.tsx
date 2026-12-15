"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { infoCuenta } from "@/lib/paises";

const CAMPO = "w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm outline-none focus:border-blue";

// Solo el dueño: conecta una tienda de iComfly con la URL y el token de su Conector IA. El token se guarda en Vault y
// no se vuelve a mostrar. Effi Connect solo usa la herramienta de lectura de chats.
export function HumanoConectar({ cuentas }: { cuentas: string[] }) {
  const router = useRouter();
  const [abierto, setAbierto] = useState(false);
  const [nombre, setNombre] = useState("");
  const [cuenta, setCuenta] = useState(cuentas[0] ?? "");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);

  if (!abierto) {
    return (
      <button onClick={() => setAbierto(true)} className="btn-primary inline-flex items-center gap-1.5 px-4 py-2 text-sm">
        <Plus className="size-4" /> Conectar tienda de iComfly
      </button>
    );
  }

  async function guardar(e: React.FormEvent) {
    e.preventDefault();
    setGuardando(true);
    setError(null);
    const { error } = await createClient().rpc("icomfly_guardar_tienda", { p_nombre: nombre, p_cuenta: cuenta, p_url: url.trim(), p_token: token.trim() });
    setGuardando(false);
    if (error) return setError(error.message);
    setToken("");
    setAbierto(false);
    router.refresh();
  }

  return (
    <form onSubmit={guardar} className="card p-4 space-y-3 max-w-xl">
      <p className="text-sm text-muted">
        En iComfly, entra a la tienda → Ajustes → Conexiones → tarjeta «Conector IA (MCP)». Copia la URL del conector y genera un token (empieza por <span className="font-mono">icf_</span>). El panel solo lee los chats que piden asesor; no escribe nada en iComfly.
      </p>
      <label className="block text-xs text-muted">Nombre de la tienda
        <input value={nombre} onChange={(e) => setNombre(e.target.value)} required maxLength={40} placeholder="Lipenza" className={`${CAMPO} mt-1 text-text`} />
      </label>
      <label className="block text-xs text-muted">Cuenta de Effi (quién la puede ver en el panel)
        <select value={cuenta} onChange={(e) => setCuenta(e.target.value)} className={`${CAMPO} mt-1 text-text`}>
          {cuentas.map((c) => <option key={c} value={c}>{infoCuenta(c).bandera} {infoCuenta(c).nombre}</option>)}
        </select>
      </label>
      <label className="block text-xs text-muted">URL del Conector IA
        <input value={url} onChange={(e) => setUrl(e.target.value)} required placeholder="https://api.icomfly.com/mcp/..." className={`${CAMPO} mt-1 text-text font-mono`} />
      </label>
      <label className="block text-xs text-muted">Token del Conector IA
        <input type="password" value={token} onChange={(e) => setToken(e.target.value)} required minLength={14} autoComplete="new-password" placeholder="icf_..." className={`${CAMPO} mt-1 text-text font-mono`} />
      </label>
      {error && <p className="text-sm text-red">{error}</p>}
      <div className="flex gap-2">
        <button type="submit" disabled={guardando} className="btn-primary px-4 py-2 text-sm disabled:opacity-50">{guardando ? "Guardando…" : "Conectar"}</button>
        <button type="button" onClick={() => setAbierto(false)} className="px-4 py-2 text-sm text-muted hover:text-text">Cancelar</button>
      </div>
    </form>
  );
}

export function HumanoQuitar({ id, nombre }: { id: number; nombre: string }) {
  const router = useRouter();
  const [ocupado, setOcupado] = useState(false);
  async function quitar() {
    if (!confirm(`¿Quitar la tienda ${nombre}? Se borra su token del panel.`)) return;
    setOcupado(true);
    const { error } = await createClient().rpc("icomfly_quitar_tienda", { p_id: id });
    setOcupado(false);
    if (error) alert(error.message);
    else router.refresh();
  }
  return (
    <button onClick={quitar} disabled={ocupado} title={`Quitar ${nombre}`} className="text-muted hover:text-red disabled:opacity-50">
      <Trash2 className="size-4" />
    </button>
  );
}
