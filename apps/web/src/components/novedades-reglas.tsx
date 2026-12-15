"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

const MODOS = [
  { id: "apagado", txt: "Apagado" },
  { id: "vista_previa", txt: "Vista previa (no toca Effi)" },
  { id: "activo", txt: "Activo (manda a Effi)" },
] as const;

// Solo el dueño: cambia el modo de las reglas automáticas de novedades de una cuenta.
export function ReglasModo({ cuenta, modo }: { cuenta: string; modo: string }) {
  const router = useRouter();
  const [ocupado, setOcupado] = useState(false);
  async function cambiar(m: string) {
    if (m === modo) return;
    if (m === "activo" && !confirm("Desde ahora, las novedades que lleguen y cumplan estas reglas se mandan solas a Effi (nuevo intento o devolución), sin pasar por las asesoras. Las que ya están en la bandeja siguen con ellas. ¿Activar?")) return;
    setOcupado(true);
    const { error } = await createClient().rpc("novedad_reglas_modo", { p_cuenta: cuenta, p_modo: m });
    setOcupado(false);
    if (error) alert(error.message);
    else router.refresh();
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {MODOS.map((m) => (
        <button key={m.id} disabled={ocupado} onClick={() => cambiar(m.id)}
          className={`rounded-lg border px-3 py-1.5 text-xs disabled:opacity-50 ${m.id === modo ? "border-blue bg-blue/10 text-text font-medium" : "border-line text-muted hover:text-text"}`}>
          {m.txt}
        </button>
      ))}
    </div>
  );
}
