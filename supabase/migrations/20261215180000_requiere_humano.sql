-- 🙋 Requiere humano: los chats de iComfly que piden un asesor (marca «Requerimiento humano»), por tienda.
-- El dueño conecta cada tienda de iComfly con la URL de su Conector IA (MCP) y su token icf_ (se guarda en Vault, nunca
-- en una tabla). auto-vigilancia?humano=1 (cron cada 5 min) llama a la herramienta de LECTURA
-- listar_conversaciones_recientes con solo = requerimiento_humano y reemplaza la foto de cada tienda. No escribe nada
-- en iComfly.

create table public.icomfly_tiendas (
  id bigint generated always as identity primary key,
  nombre text not null,
  cuenta text not null references public.effi_accounts(slug) on delete cascade, -- para los permisos del panel
  conector_url text not null check (conector_url ~ '^https://api\.icomfly\.com/mcp/[A-Za-z0-9_-]+$'),
  activa boolean not null default true,
  ultimo_ok timestamptz,
  ultimo_error text,
  creado_en timestamptz not null default now()
);
alter table public.icomfly_tiendas enable row level security;

create table public.humano_chats (
  tienda_id bigint not null references public.icomfly_tiendas(id) on delete cascade,
  chat_id bigint not null,
  telefono text,
  nombre text,
  plataforma text,
  motivo text,
  tipo text,
  marcado_en timestamptz,
  ultimo_mensaje text,
  ultimo_de text,
  ultimo_en timestamptz,
  pendiente boolean,
  bot_apagado boolean,
  etiquetas jsonb,
  visto_en timestamptz not null default now(),
  primary key (tienda_id, chat_id)
);
alter table public.humano_chats enable row level security;

-- Solo el dueño conecta o quita tiendas. El token va a Vault con el nombre icomfly_token_<id>.
create function public.icomfly_guardar_tienda(p_nombre text, p_cuenta text, p_url text, p_token text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_id bigint; v_sec uuid;
begin
  if not public.app_es_owner() then raise exception 'Solo el dueño puede conectar tiendas de iComfly'; end if;
  if coalesce(trim(p_nombre), '') = '' then raise exception 'Falta el nombre de la tienda'; end if;
  if p_token !~ '^icf_[A-Za-z0-9_-]{10,}$' then raise exception 'El token debe ser el del Conector IA (empieza por icf_)'; end if;
  insert into public.icomfly_tiendas (nombre, cuenta, conector_url) values (trim(p_nombre), p_cuenta, trim(p_url))
  returning id into v_id;
  select id into v_sec from vault.secrets where name = 'icomfly_token_' || v_id;
  if v_sec is null then perform vault.create_secret(p_token, 'icomfly_token_' || v_id, 'Token Conector IA iComfly de ' || trim(p_nombre));
  else perform vault.update_secret(v_sec, p_token); end if;
  return v_id;
end $$;
revoke all on function public.icomfly_guardar_tienda(text, text, text, text) from public, anon;
grant execute on function public.icomfly_guardar_tienda(text, text, text, text) to authenticated;

create function public.icomfly_quitar_tienda(p_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.app_es_owner() then raise exception 'Solo el dueño puede quitar tiendas de iComfly'; end if;
  delete from vault.secrets where name = 'icomfly_token_' || p_id;
  delete from public.icomfly_tiendas where id = p_id;
end $$;
revoke all on function public.icomfly_quitar_tienda(bigint) from public, anon;
grant execute on function public.icomfly_quitar_tienda(bigint) to authenticated;

-- Para la función del cron (service_role): tiendas activas con su token.
create function public.icomfly_tiendas_con_token() returns table (id bigint, nombre text, conector_url text, token text)
language sql security definer set search_path = '' as $$
  select t.id, t.nombre, t.conector_url, s.decrypted_secret
  from public.icomfly_tiendas t join vault.decrypted_secrets s on s.name = 'icomfly_token_' || t.id
  where t.activa;
$$;
revoke all on function public.icomfly_tiendas_con_token() from public, anon, authenticated;
grant execute on function public.icomfly_tiendas_con_token() to service_role;

-- Foto completa de una tienda: lo que no viene ya no pide asesor y se borra. p_error = la llamada falló (no se toca la foto).
create function public.humano_ingest(p_tienda bigint, p_chats jsonb, p_error text default null) returns int
language plpgsql security definer set search_path = '' set timezone = 'UTC' as $$
declare n int := 0;
begin
  if p_error is not null then
    update public.icomfly_tiendas set ultimo_error = left(p_error, 300) where id = p_tienda;
    return 0;
  end if;
  delete from public.humano_chats h where h.tienda_id = p_tienda
    and not exists (select 1 from jsonb_array_elements(coalesce(p_chats, '[]'::jsonb)) c where (c ->> 'id')::bigint = h.chat_id);
  insert into public.humano_chats as h (tienda_id, chat_id, telefono, nombre, plataforma, motivo, tipo, marcado_en,
    ultimo_mensaje, ultimo_de, ultimo_en, pendiente, bot_apagado, etiquetas, visto_en)
  select p_tienda, (c ->> 'id')::bigint, c ->> 'phone_number', c ->> 'display_name', c ->> 'platform',
    c -> 'requerimiento_humano' ->> 'motivo', c -> 'requerimiento_humano' ->> 'tipo',
    nullif(c -> 'requerimiento_humano' ->> 'hora', '')::timestamptz,
    left(c ->> 'last_message_text', 300), c ->> 'last_message_sender', nullif(c ->> 'last_message_at', '')::timestamptz,
    (c ->> 'pendiente_respuesta')::boolean, (c ->> 'respuesta_automatica_desactivada')::boolean, c -> 'etiquetas', now()
  from jsonb_array_elements(coalesce(p_chats, '[]'::jsonb)) c
  where c ->> 'id' is not null
  on conflict (tienda_id, chat_id) do update set
    telefono = excluded.telefono, nombre = excluded.nombre, plataforma = excluded.plataforma, motivo = excluded.motivo,
    tipo = excluded.tipo, marcado_en = excluded.marcado_en, ultimo_mensaje = excluded.ultimo_mensaje,
    ultimo_de = excluded.ultimo_de, ultimo_en = excluded.ultimo_en, pendiente = excluded.pendiente,
    bot_apagado = excluded.bot_apagado, etiquetas = excluded.etiquetas, visto_en = now();
  get diagnostics n = row_count;
  update public.icomfly_tiendas set ultimo_ok = now(), ultimo_error = null where id = p_tienda;
  return n;
end $$;
revoke all on function public.humano_ingest(bigint, jsonb, text) from public, anon, authenticated;
grant execute on function public.humano_ingest(bigint, jsonb, text) to service_role;

-- Lo que ve el panel (módulo Disponible en oficina, el de llamar a los clientes). Sin tokens.
create function public.humano_lista() returns jsonb
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  select jsonb_build_object(
    'tiendas', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'nombre', t.nombre, 'cuenta', t.cuenta,
        'conector_url', case when public.app_es_owner() then t.conector_url end,
        'ultimo_ok', t.ultimo_ok, 'ultimo_error', t.ultimo_error) order by t.nombre)
      from public.icomfly_tiendas t where t.cuenta = any (public.app_cuentas_visibles('oficina'))), '[]'::jsonb),
    'chats', coalesce((select jsonb_agg(jsonb_build_object('tienda_id', h.tienda_id, 'chat_id', h.chat_id,
        'telefono', h.telefono, 'nombre', h.nombre, 'plataforma', h.plataforma, 'motivo', h.motivo, 'tipo', h.tipo,
        'marcado_en', h.marcado_en, 'ultimo_mensaje', h.ultimo_mensaje, 'ultimo_de', h.ultimo_de, 'ultimo_en', h.ultimo_en,
        'pendiente', h.pendiente, 'bot_apagado', h.bot_apagado) order by h.marcado_en nulls last)
      from public.humano_chats h join public.icomfly_tiendas t on t.id = h.tienda_id
      where t.cuenta = any (public.app_cuentas_visibles('oficina'))), '[]'::jsonb),
    'es_owner', public.app_es_owner());
$$;
revoke all on function public.humano_lista() from public, anon;
grant execute on function public.humano_lista() to authenticated;

create function public.humano_disparar() returns bigint
language sql security definer set search_path = '' as $$
  select net.http_post(
    url := public.effi_functions_url() || 'auto-vigilancia?humano=1',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-sync-token', (select decrypted_secret from vault.decrypted_secrets where name = 'effi_sync_token')),
    body := '{}'::jsonb, timeout_milliseconds := 60000);
$$;
revoke all on function public.humano_disparar() from public, anon, authenticated;
select cron.schedule('requiere-humano', '*/5 * * * *', $c$
  select public.humano_disparar() where public.effi_functions_url() is not null
    and exists (select 1 from public.icomfly_tiendas where activa);
$c$);
