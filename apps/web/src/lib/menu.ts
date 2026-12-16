// Menú lateral: las pestañas principales del tablero (mismo orden, nombre y emoji)
// más las vistas en vivo de Effi Connect.

import type { ModuloId } from "./modulos";

// Cada pantalla pide un módulo (lib/modulos); las de solo dueño no se pueden dar a nadie más.
export type ItemMenu = {
  href: string;
  label: string;
  emoji: string;
  estado: "vivo" | "pronto";
  soloOwner?: boolean;
  soloSocios?: boolean; // solo el dueño y los socios (no empleados ni proveedores, aunque tengan el módulo)
  soloProveeduria?: boolean; // solo si el usuario ve alguna empresa de proveeduría
  noProveeduria?: boolean; // oculto para socios y trabajadores que solo ven proveeduría (el dueño lo ve igual)
  modulo?: ModuloId;
  exacto?: boolean; // se marca activo solo en esa dirección exacta (no en las que cuelgan de ella)
};

// Orden del menú: lo del día a día arriba (Datos, Disp. en Oficina, Novedades, Agente), luego lo en vivo y al final lo
// que todavía no está ("pronto"). Las de solo dueño van en "Solo para ti".
export const MENU_PRINCIPAL: ItemMenu[] = [
  { href: "/", label: "Datos", emoji: "🛒", estado: "vivo", modulo: "resumen" },
  { href: "/operacion", label: "Panel de operación", emoji: "🧭", estado: "vivo", modulo: "resumen", noProveeduria: true },
  { href: "/oficina", label: "Disp. en Oficina", emoji: "🏤", estado: "vivo", modulo: "oficina", noProveeduria: true },
  { href: "/novedades", label: "Novedades", emoji: "⚠️", estado: "vivo", modulo: "novedades", noProveeduria: true },
  { href: "/humano", label: "Requiere humano", emoji: "🙋", estado: "vivo", modulo: "oficina", noProveeduria: true },
  { href: "/agente", label: "Agente", emoji: "🤖", estado: "vivo", modulo: "automatizacion" },
  { href: "/despacho", label: "Despacho", emoji: "⏱️", estado: "vivo", modulo: "guias", noProveeduria: true },
  { href: "/sin-subir", label: "Pedidos sin subir", emoji: "📤", estado: "vivo", modulo: "guias", noProveeduria: true },
  { href: "/proveeduria", label: "Proveeduría", emoji: "🏭", estado: "vivo", modulo: "proveeduria", soloProveeduria: true },
  { href: "/global", label: "Global", emoji: "🌎", estado: "vivo", modulo: "global" },
  { href: "/publicidad", label: "Publicidad", emoji: "📢", estado: "vivo", modulo: "resumen", noProveeduria: true, soloSocios: true },
  { href: "/sin-liquidar", label: "Guías sin liquidar", emoji: "⏳", estado: "vivo", modulo: "dinero" },
  { href: "/pedidos", label: "Pedidos", emoji: "📦", estado: "vivo", soloOwner: true },
  { href: "/conciliacion", label: "Conciliación", emoji: "🏦", estado: "vivo", soloOwner: true },
  { href: "/sync", label: "Estado de los datos", emoji: "🔄", estado: "vivo", soloOwner: true },
  { href: "/cargas", label: "Cargar archivos", emoji: "📤", estado: "vivo", soloOwner: true },
  { href: "/usuarios", label: "Usuarios y permisos", emoji: "👥", estado: "vivo", soloOwner: true },
  { href: "/configuracion", label: "Configuración", emoji: "⚙️", estado: "vivo", soloOwner: true },
];

export const MENU_EN_VIVO: ItemMenu[] = [
  { href: "/guias", label: "Transportadoras y ciudades", emoji: "🚚", estado: "vivo", modulo: "guias", noProveeduria: true },
  { href: "/wallet-en-vivo", label: "Wallet en vivo", emoji: "🪙", estado: "vivo", modulo: "dinero" },
  { href: "/dinero", label: "Wallet y PyG Effi", emoji: "💰", estado: "vivo", modulo: "dinero", noProveeduria: true },
];

export const MENU_PRONTO: ItemMenu[] = [
  { href: "/productos", label: "Productos", emoji: "📦", estado: "pronto", modulo: "resumen" },
  { href: "/flujo-caja", label: "Flujo de Caja", emoji: "💵", estado: "pronto", modulo: "dinero" },
  { href: "/pagos-publicidad", label: "Pagos de publicidad", emoji: "💳", estado: "pronto", modulo: "dinero" },
  { href: "/utilidad", label: "Utilidad", emoji: "📈", estado: "pronto", modulo: "resumen" },
  { href: "/glosario", label: "Glosario", emoji: "📖", estado: "vivo" },
];

// Fidelización: control de los clientes asignados a un fidelizador. Oculto hasta que el dueño lo activa en Configuración.
export const MENU_FIDELIZACION: ItemMenu[] = [
  { href: "/fidelizacion", label: "Resumen", emoji: "🎯", estado: "vivo", modulo: "fidelizacion", exacto: true },
  { href: "/fidelizacion/bonificacion", label: "Bonificación", emoji: "🎁", estado: "vivo", modulo: "fidelizacion" },
  { href: "/fidelizacion/cumpleanos", label: "Cumpleaños", emoji: "🎂", estado: "vivo", modulo: "fidelizacion" },
  { href: "/fidelizacion/volumen", label: "Volumen de envíos", emoji: "📈", estado: "vivo", modulo: "fidelizacion" },
  { href: "/fidelizacion/clientes", label: "Clientes y guías", emoji: "👥", estado: "vivo", modulo: "fidelizacion" },
  { href: "/fidelizacion/reglas", label: "Reglas y datos", emoji: "📐", estado: "vivo", modulo: "fidelizacion" },
];
