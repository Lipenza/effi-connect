-- ⏱ Despacho: vigila que cada bodega o proveedor meta sus guías en una relación de despacho.
-- auto-vigilancia?despacho=1 (cron cada 30 min) trae de Effi las guías vigentes de los últimos 5 días de cada cuenta y
-- las pasa crudas a despacho_ingest. La tabla guarda si la guía ya está en una relación de despacho y, cuando la vemos
-- pasar de "sin relación" a "con relación", la hora aproximada (relacion_vista_en) para medir cuánto tardó.
-- Solo lee Effi: no crea ni cambia nada allá.

create table public.despacho_guias (
  cuenta text not null references public.effi_accounts(slug) on delete cascade,
  empresa bigint not null,
  sucursal int not null,
  id bigint not null,
  id_transaccion text,
  guia text,
  transportadora text,
  despacha text,              -- proveedor dropshipping si lo hay; si no, el remitente (la bodega)
  remitente text,
  ciudad text,
  departamento text,
  destinatario text,
  valor_recaudo numeric,
  divisa text,
  fecha_trans_texto text,     -- tal cual la da Effi (hora local de la empresa)
  creada timestamptz,
  est_efficommerce int,
  estado_efficommerce text,
  relacion text,              -- prefijo-id de la relación de despacho (null = no está en ninguna)
  relacion_empresa text,
  relacion_vista_en timestamptz,
  vista_sin_relacion boolean not null default false,
  revisada_en timestamptz not null default now(),
  primary key (cuenta, empresa, sucursal, id)
);
create index on public.despacho_guias (cuenta, creada desc);
alter table public.despacho_guias enable row level security;

create function public.despacho_ingest(p_cuenta text, p_paginas jsonb) returns int
language plpgsql security definer set search_path = '' set timezone = 'UTC' as $$
declare
  v_off int := coalesce((select tz_offset_min from public.effi_accounts where slug = p_cuenta), -300);
  n int;
begin
  with filas as (
    select r from jsonb_array_elements(coalesce(p_paginas, '[]'::jsonb)) p,
                  jsonb_array_elements(coalesce(p -> 'data', '[]'::jsonb)) r
  ), datos as (
    select (r ->> 'empresa')::bigint empresa, (r ->> 'sucursal')::int sucursal, (r ->> 'id')::bigint id,
      r ->> 'id_transaccion' id_transaccion, nullif(r ->> 'guia', '') guia,
      coalesce(nullif(r ->> 'nombre_transportadora_efficommerce', ''), r ->> 'nombre_transportadora') transportadora,
      coalesce(nullif(r ->> 'nombre_empresa_proveedor', ''), r ->> 'nombre_remitente') despacha,
      r ->> 'nombre_remitente' remitente,
      r ->> 'nombre_ciudad_destinatario' ciudad, r ->> 'nombre_provincia_destinatario' departamento,
      r ->> 'nombre_destinatario' destinatario,
      nullif(r ->> 'valor_recaudo', '')::numeric valor_recaudo, r ->> 'divisa' divisa,
      r ->> 'fecha_trans' fecha_trans_texto,
      ((r ->> 'fecha_trans')::timestamp - make_interval(mins => v_off)) at time zone 'UTC' creada,
      nullif(r ->> 'est_guia_efficommerce', '')::int est_efficommerce, r ->> 'estado_efficommerce' estado_efficommerce,
      case when nullif(r ->> 'id_relacion_despacho', '') is not null
           then concat_ws('-', nullif(r ->> 'prefijo_relacion_despacho', ''), r ->> 'id_relacion_despacho') end relacion,
      r ->> 'nombre_empresa_relacion_despacho' relacion_empresa,
      coalesce(r ->> 'vigente', '1') = '1' vigente
    from filas
    where r ->> 'id' is not null
  ), borrar as (
    delete from public.despacho_guias g using datos d
     where not d.vigente and g.cuenta = p_cuenta and g.empresa = d.empresa and g.sucursal = d.sucursal and g.id = d.id
  )
  insert into public.despacho_guias as g (cuenta, empresa, sucursal, id, id_transaccion, guia, transportadora, despacha, remitente,
    ciudad, departamento, destinatario, valor_recaudo, divisa, fecha_trans_texto, creada, est_efficommerce, estado_efficommerce,
    relacion, relacion_empresa, vista_sin_relacion, revisada_en)
  select p_cuenta, empresa, sucursal, id, id_transaccion, guia, transportadora, despacha, remitente, ciudad, departamento,
    destinatario, valor_recaudo, divisa, fecha_trans_texto, creada, est_efficommerce, estado_efficommerce,
    relacion, relacion_empresa, relacion is null, now()
  from datos where vigente
  on conflict (cuenta, empresa, sucursal, id) do update set
    id_transaccion = excluded.id_transaccion, guia = excluded.guia, transportadora = excluded.transportadora,
    despacha = excluded.despacha, remitente = excluded.remitente, ciudad = excluded.ciudad,
    departamento = excluded.departamento, destinatario = excluded.destinatario, valor_recaudo = excluded.valor_recaudo,
    divisa = excluded.divisa, fecha_trans_texto = excluded.fecha_trans_texto, creada = excluded.creada,
    est_efficommerce = excluded.est_efficommerce, estado_efficommerce = excluded.estado_efficommerce,
    relacion = excluded.relacion, relacion_empresa = excluded.relacion_empresa,
    -- La hora en que la vimos entrar a una relación (solo si antes la vimos sin relación).
    relacion_vista_en = case when g.relacion is null and excluded.relacion is not null and g.vista_sin_relacion then now()
                             else g.relacion_vista_en end,
    vista_sin_relacion = g.vista_sin_relacion or excluded.relacion is null,
    revisada_en = now();
  get diagnostics n = row_count;
  delete from public.despacho_guias where cuenta = p_cuenta and creada < now() - interval '15 days';
  return n;
end $$;
revoke all on function public.despacho_ingest(text, jsonb) from public, anon, authenticated;
grant execute on function public.despacho_ingest(text, jsonb) to service_role;

-- Lo que ve el panel: las guías de los últimos días de las cuentas que el usuario puede ver (módulo Guías).
create function public.despacho_lista(p_dias int default 7) returns jsonb
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'cuenta', g.cuenta, 'id_transaccion', g.id_transaccion, 'guia', g.guia, 'transportadora', g.transportadora,
      'despacha', g.despacha, 'ciudad', g.ciudad, 'departamento', g.departamento, 'destinatario', g.destinatario,
      'valor_recaudo', g.valor_recaudo, 'divisa', g.divisa, 'creada', g.creada, 'estado', g.estado_efficommerce,
      'est', g.est_efficommerce, 'relacion', g.relacion, 'relacion_empresa', g.relacion_empresa,
      'relacion_vista_en', g.relacion_vista_en, 'revisada_en', g.revisada_en, 'tz', a.tz_offset_min
    ) order by g.creada desc), '[]'::jsonb)
  from public.despacho_guias g join public.effi_accounts a on a.slug = g.cuenta
  where g.cuenta = any (public.app_cuentas_visibles('guias'))
    and g.creada >= now() - make_interval(days => least(greatest(p_dias, 1), 15));
$$;
revoke all on function public.despacho_lista(int) from public, anon;
grant execute on function public.despacho_lista(int) to authenticated;

create function public.despacho_disparar() returns bigint
language sql security definer set search_path = '' as $$
  select net.http_post(
    url := public.effi_functions_url() || 'auto-vigilancia?despacho=1',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-sync-token', (select decrypted_secret from vault.decrypted_secrets where name = 'effi_sync_token')),
    body := '{}'::jsonb, timeout_milliseconds := 120000);
$$;
revoke all on function public.despacho_disparar() from public, anon, authenticated;
select cron.schedule('despacho-relaciones', '7,37 * * * *', $c$
  select public.despacho_disparar() where public.effi_functions_url() is not null;
$c$);
