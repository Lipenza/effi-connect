-- 📤 Pedidos sin subir: pedidos confirmados en iComfly que todavía no llegaron a Effi, por tienda, con el motivo.
-- auto-vigilancia?sinsubir=1 (cron cada 10 min) los lee con herramientas de LECTURA del Conector IA de cada tienda
-- (pedidos_por_despachar sin los ya enviados a Effi + ver_cola_envio_automatico para el motivo). No envía nada.

create table public.pedidos_sin_subir (
  tienda_id bigint not null references public.icomfly_tiendas(id) on delete cascade,
  pedido_id bigint not null,
  numero text,
  cliente text,
  telefono text,
  ciudad text,
  departamento text,
  producto text,
  cantidad int,
  total numeric,
  recaudo text,
  creado_en timestamptz,
  asistente text,          -- estado en el envío automático: failed, skipped, pending… o null (nunca entró)
  motivo text,
  visto_en timestamptz not null default now(),
  primary key (tienda_id, pedido_id)
);
alter table public.pedidos_sin_subir enable row level security;

alter table public.icomfly_tiendas add column if not exists sinsubir_ok timestamptz, add column if not exists sinsubir_error text;

-- Foto completa de una tienda (lo que ya no viene, ya subió o se canceló, y se borra). p_error = la lectura falló.
create function public.sinsubir_ingest(p_tienda bigint, p_pedidos jsonb, p_error text default null) returns int
language plpgsql security definer set search_path = '' set timezone = 'UTC' as $$
declare n int := 0;
begin
  if p_error is not null then
    update public.icomfly_tiendas set sinsubir_error = left(p_error, 300) where id = p_tienda;
    return 0;
  end if;
  delete from public.pedidos_sin_subir s where s.tienda_id = p_tienda
    and not exists (select 1 from jsonb_array_elements(coalesce(p_pedidos, '[]'::jsonb)) p where (p ->> 'id')::bigint = s.pedido_id);
  insert into public.pedidos_sin_subir as s (tienda_id, pedido_id, numero, cliente, telefono, ciudad, departamento, producto,
    cantidad, total, recaudo, creado_en, asistente, motivo, visto_en)
  select p_tienda, (p ->> 'id')::bigint, coalesce(p ->> 'shopify_display_number', p ->> 'order_number'), p ->> 'shipping_name',
    p ->> 'shipping_phone', p ->> 'shipping_city', p ->> 'shipping_department', p ->> 'product_name',
    nullif(p ->> 'quantity', '')::numeric::int, nullif(p ->> 'total', '')::numeric, p ->> 'tipo_recaudo',
    nullif(p ->> 'created_at', '')::timestamptz, p ->> 'en_fila_asistente', left(p ->> 'motivo', 500), now()
  from jsonb_array_elements(coalesce(p_pedidos, '[]'::jsonb)) p
  where p ->> 'id' is not null
  on conflict (tienda_id, pedido_id) do update set
    numero = excluded.numero, cliente = excluded.cliente, telefono = excluded.telefono, ciudad = excluded.ciudad,
    departamento = excluded.departamento, producto = excluded.producto, cantidad = excluded.cantidad, total = excluded.total,
    recaudo = excluded.recaudo, creado_en = excluded.creado_en, asistente = excluded.asistente, motivo = excluded.motivo,
    visto_en = now();
  get diagnostics n = row_count;
  update public.icomfly_tiendas set sinsubir_ok = now(), sinsubir_error = null where id = p_tienda;
  return n;
end $$;
revoke all on function public.sinsubir_ingest(bigint, jsonb, text) from public, anon, authenticated;
grant execute on function public.sinsubir_ingest(bigint, jsonb, text) to service_role;

-- Lo que ve el panel (módulo Guías y En vivo, el del despacho). Sin tokens.
create function public.sinsubir_lista() returns jsonb
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  select jsonb_build_object(
    'tiendas', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'nombre', t.nombre, 'cuenta', t.cuenta,
        'ultimo_ok', t.sinsubir_ok, 'ultimo_error', t.sinsubir_error) order by t.nombre)
      from public.icomfly_tiendas t where t.activa and t.cuenta = any (public.app_cuentas_visibles('guias'))), '[]'::jsonb),
    'pedidos', coalesce((select jsonb_agg(jsonb_build_object('tienda_id', s.tienda_id, 'pedido_id', s.pedido_id,
        'numero', s.numero, 'cliente', s.cliente, 'telefono', s.telefono, 'ciudad', s.ciudad, 'departamento', s.departamento,
        'producto', s.producto, 'cantidad', s.cantidad, 'total', s.total, 'recaudo', s.recaudo, 'creado_en', s.creado_en,
        'asistente', s.asistente, 'motivo', s.motivo) order by s.creado_en)
      from public.pedidos_sin_subir s join public.icomfly_tiendas t on t.id = s.tienda_id
      where t.activa and t.cuenta = any (public.app_cuentas_visibles('guias'))), '[]'::jsonb));
$$;
revoke all on function public.sinsubir_lista() from public, anon;
grant execute on function public.sinsubir_lista() to authenticated;

create function public.sinsubir_disparar() returns bigint
language sql security definer set search_path = '' as $$
  select net.http_post(
    url := public.effi_functions_url() || 'auto-vigilancia?sinsubir=1',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-sync-token', (select decrypted_secret from vault.decrypted_secrets where name = 'effi_sync_token')),
    body := '{}'::jsonb, timeout_milliseconds := 120000);
$$;
revoke all on function public.sinsubir_disparar() from public, anon, authenticated;
select cron.schedule('pedidos-sin-subir', '1,11,21,31,41,51 * * * *', $c$
  select public.sinsubir_disparar() where public.effi_functions_url() is not null
    and exists (select 1 from public.icomfly_tiendas where activa);
$c$);
