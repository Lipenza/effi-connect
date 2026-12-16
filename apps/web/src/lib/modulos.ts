// Módulos de Effi Connect que el dueño le puede dar a un empleado o a un proveedor (los socios ven todos los de sus
// tiendas y el dueño ve todo). Cada módulo abre una o varias pantallas del menú.

export const MODULOS = [
  { id: "resumen", nombre: "Datos", detalle: "Ventas, despachos, PyG, utilidad y panel de operación", rutas: ["/", "/operacion"] },
  { id: "global", nombre: "Global", detalle: "Todos los países juntos", rutas: ["/global"] },
  { id: "oficina", nombre: "Disponible en oficina y Requiere humano", detalle: "CRM para llamar a los clientes y chats de iComfly que piden asesor", rutas: ["/oficina", "/humano"] },
  { id: "guias", nombre: "Guías y En vivo", detalle: "Transportadoras, ciudades, la operación en vivo, el despacho de las bodegas y los pedidos de iComfly sin subir a Effi", rutas: ["/guias", "/en-vivo", "/despacho", "/sin-subir"] },
  { id: "novedades", nombre: "Novedades", detalle: "Novedades de las guías", rutas: ["/novedades"] },
  { id: "dinero", nombre: "Dinero", detalle: "Wallet y PyG, Wallet en vivo y guías sin liquidar", rutas: ["/dinero", "/wallet-en-vivo", "/sin-liquidar"] },
  { id: "automatizacion", nombre: "Agente", detalle: "Órdenes de venta y novedades del agente", rutas: ["/agente"] },
  { id: "proveeduria", nombre: "Proveeduría", detalle: "Tablero de la proveeduría: ventas a las tiendas, inventario, compras y cartera", rutas: ["/proveeduria"] },
  { id: "fidelizacion", nombre: "Fidelización", detalle: "Bonificaciones, cumpleaños y volumen de envíos de los clientes fidelizados", rutas: ["/fidelizacion"] },
] as const;
export type ModuloId = (typeof MODULOS)[number]["id"];

export type Rol = "owner" | "socio" | "empleado" | "proveedor" | "pendiente" | "rechazado";
export const ROLES: Record<"socio" | "empleado" | "proveedor", { nombre: string; detalle: string }> = {
  socio: { nombre: "Socio", detalle: "Entra a las tiendas de su sociedad y ve todos los módulos" },
  empleado: { nombre: "Empleado", detalle: "Entra a las tiendas que le asignes y solo a los módulos que marques" },
  proveedor: { nombre: "Proveeduría", detalle: "Entra a las cuentas de proveeduría que le asignes, con los módulos que marques" },
};

// Fidelización viene oculta; el dueño la muestra junto a los demás módulos o deja el panel solo con ella (Configuración).
export type ModoFide = "oculto" | "junto" | "solo";
export type Acceso = { rol: Rol; activo: boolean; modulos: string[]; fide?: ModoFide };

export const tieneModulo = (u: Acceso, m: ModuloId) =>
  u.activo && (m === "fidelizacion" ? (u.fide ?? "oculto") !== "oculto" : u.fide !== "solo") && (u.rol === "owner" || u.rol === "socio" || ((u.rol === "empleado" || u.rol === "proveedor") && u.modulos.includes(m)));

// Dueño y socios: pantallas que no se le dan a empleados ni proveedores (p. ej. 📢 Publicidad).
export const esSocio = (u: Acceso) => u.activo && u.fide !== "solo" && (u.rol === "owner" || u.rol === "socio");

// Primera pantalla a la que el usuario sí puede entrar (para mandarlo ahí si abre una que no tiene).
export function primeraRuta(u: Acceso) {
  const m = MODULOS.find((x) => tieneModulo(u, x.id));
  return m ? m.rutas[0] : u.fide === "solo" ? "/fidelizacion" : "/glosario";
}
