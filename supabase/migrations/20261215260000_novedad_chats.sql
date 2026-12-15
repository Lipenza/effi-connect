-- 💬 Lo que respondió el cliente en iComfly, al lado de cada novedad de la bandeja.
-- auto-vigilancia?novchat=1 (cron cada 10 min) toma las novedades pendientes, busca el chat del cliente en las tiendas
-- de iComfly conectadas a esa cuenta (herramienta de LECTURA ver_conversacion_whatsapp) y guarda los mensajes desde
-- que llegó la novedad. No escribe nada en iComfly ni en Effi.

create table public.novedad_chats (
  cuenta text not null,
  empresa bigint not null,
  novedad bigint not null,
  tienda_id bigint references public.icomfly_tiendas(id) on delete set null,
  tienda text,
  telefono text,
  mensajes jsonb not null default '[]'::jsonb,   -- [{de: cliente|bot|equipo, texto, en}]
  cliente_ultimo_en timestamptz,
  revisado_en timestamptz not null default now(),
  primary key (cuenta, empresa, novedad)
);
alter table public.novedad_chats enable row level security;

-- Para la función del cron: novedades pendientes (últimos 10 días) con el teléfono de la guía y las tiendas de iComfly
-- de esa cuenta.
create function public.novedad_chat_pendientes() returns jsonb
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'cuenta', n.cuenta, 'empresa', n.empresa, 'id', n.id, 'desde', n.fecha_trans,
      'telefono', g.telefonos_destinatario,
      'tiendas', (select coalesce(jsonb_agg(t.id), '[]'::jsonb) from public.icomfly_tiendas t where t.cuenta = n.cuenta and t.activa))), '[]'::jsonb)
  from public.effi_novedades n
  left join lateral (select v.telefonos_destinatario from public.v_guias v
    where v.cuenta = n.cuenta and v.guia = n.guia and not v.anulada limit 1) g on true
  where n.t_novedad = 2 and n.est_novedad = 1 and n.vigente is not false and n.guia is not null
    and n.fecha_trans >= now() - interval '10 days'
    and exists (select 1 from public.icomfly_tiendas t where t.cuenta = n.cuenta and t.activa);
$$;
revoke all on function public.novedad_chat_pendientes() from public, anon, authenticated;
grant execute on function public.novedad_chat_pendientes() to service_role;

create function public.novedad_chat_guardar(p_filas jsonb) returns int
language plpgsql security definer set search_path = '' set timezone = 'UTC' as $$
declare n int;
begin
  insert into public.novedad_chats as c (cuenta, empresa, novedad, tienda_id, tienda, telefono, mensajes, cliente_ultimo_en, revisado_en)
  select f ->> 'cuenta', (f ->> 'empresa')::bigint, (f ->> 'id')::bigint, nullif(f ->> 'tienda_id', '')::bigint, f ->> 'tienda',
    f ->> 'telefono', coalesce(f -> 'mensajes', '[]'::jsonb), nullif(f ->> 'cliente_ultimo_en', '')::timestamptz, now()
  from jsonb_array_elements(coalesce(p_filas, '[]'::jsonb)) f
  on conflict (cuenta, empresa, novedad) do update set
    tienda_id = excluded.tienda_id, tienda = excluded.tienda, telefono = excluded.telefono, mensajes = excluded.mensajes,
    cliente_ultimo_en = excluded.cliente_ultimo_en, revisado_en = now();
  get diagnostics n = row_count;
  delete from public.novedad_chats where revisado_en < now() - interval '15 days';
  return n;
end $$;
revoke all on function public.novedad_chat_guardar(jsonb) from public, anon, authenticated;
grant execute on function public.novedad_chat_guardar(jsonb) to service_role;

-- Lo que ve la bandeja: los chats de las novedades de una cuenta, por "empresa|novedad".
create function public.novedad_chats_ver(p_cuenta text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when p_cuenta = any (public.app_cuentas_visibles('novedades')) then coalesce(jsonb_object_agg(
      c.empresa || '|' || c.novedad,
      jsonb_build_object('tienda', c.tienda, 'mensajes', c.mensajes, 'cliente_ultimo_en', c.cliente_ultimo_en, 'revisado_en', c.revisado_en)),
    '{}'::jsonb) end
  from public.novedad_chats c where c.cuenta = p_cuenta;
$$;
revoke all on function public.novedad_chats_ver(text) from public, anon;
grant execute on function public.novedad_chats_ver(text) to authenticated;

create function public.novedad_chat_disparar() returns bigint
language sql security definer set search_path = '' as $$
  select net.http_post(
    url := public.effi_functions_url() || 'auto-vigilancia?novchat=1',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-sync-token', (select decrypted_secret from vault.decrypted_secrets where name = 'effi_sync_token')),
    body := '{}'::jsonb, timeout_milliseconds := 120000);
$$;
revoke all on function public.novedad_chat_disparar() from public, anon, authenticated;
select cron.schedule('novedades-chats', '3,13,23,33,43,53 * * * *', $c$
  select public.novedad_chat_disparar() where public.effi_functions_url() is not null
    and exists (select 1 from public.icomfly_tiendas where activa);
$c$);
