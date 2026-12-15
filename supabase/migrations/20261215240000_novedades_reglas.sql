-- 🤖 Reglas automáticas de novedades (aprobadas por el dueño el 15-dic-2026), por cuenta:
--   A) «Se rehúsa / se negó a recibir» que llega directo desde «En tránsito» (la guía no salió a reparto), primera
--      novedad de la guía → nuevo intento con los mismos datos de la guía, y queda en la lista para reclamar.
--   B) Segunda novedad (o más) de la misma guía → devolver.
--   Lo demás (incluido «se rehúsa» que viene de «En reparto») sigue en la bandeja para las asesoras.
-- Modos: apagado | vista_previa (calcula y muestra qué haría, sin tocar Effi) | activo (lo manda a Effi por el mismo
-- camino de la bandeja: novedad_envios + función novedades?accion=enviar). Arranca en vista_previa.

create table public.novedad_reglas_config (
  cuenta text primary key references public.effi_accounts (slug) on delete cascade,
  modo text not null default 'vista_previa' check (modo in ('apagado', 'vista_previa', 'activo')),
  cambiado_por text,
  cambiado_en timestamptz not null default now()
);
alter table public.novedad_reglas_config enable row level security;
insert into public.novedad_reglas_config (cuenta) select slug from public.effi_accounts where tipo = 'tienda' and activa
on conflict do nothing;

create table public.novedad_auto (
  cuenta text not null,
  empresa bigint not null,
  novedad bigint not null,
  guia text,
  nombre_novedad text,
  transportadora text,
  ciudad text,
  regla text not null check (regla in ('rehusa_sin_reparto', 'segunda_novedad')),
  accion text not null check (accion in ('reintentar', 'devolver')),
  modo text not null,
  id_solucion integer,
  nombre_solucion text,
  envio_id bigint,
  detalle text,
  creado_en timestamptz not null default now(),
  primary key (cuenta, empresa, novedad, modo)
);
alter table public.novedad_auto enable row level security;
create policy novedad_auto_leer on public.novedad_auto for select to authenticated
  using (cuenta = any ((select public.app_cuentas_visibles('novedades'))::text[]));

create function public.novedades_auto_evaluar() returns jsonb
language plpgsql security definer set search_path = '' set timezone = 'UTC' as $$
declare
  r record; s record; v_env bigint; v_fecha date; v_tel text; v_det text; n_prev int := 0; n_env int := 0; n_err int := 0;
begin
  for r in
    with pend as (
      select n.*, c.modo, a.tz_offset_min,
        (select count(*) from public.effi_novedades o where o.cuenta = n.cuenta and o.guia = n.guia and o.t_novedad = 2
           and o.vigente is not false and (o.fecha_trans, o.id) < (n.fecha_trans, n.id)) as previas,
        (select coalesce(e.estado_new_efficommerce, e.estado_new) from public.effi_guia_estados e
           where e.cuenta = n.cuenta and e.guia = n.guia and e.fecha_hist_est < n.fecha_trans
           order by e.fecha_hist_est desc limit 1) as estado_previo
      from public.effi_novedades n
      join public.novedad_reglas_config c on c.cuenta = n.cuenta and c.modo <> 'apagado'
      join public.effi_accounts a on a.slug = n.cuenta
      where n.t_novedad = 2 and n.est_novedad = 1 and n.vigente is not false and n.guia is not null
        and n.fecha_trans >= now() - interval '3 days'
        and not exists (select 1 from public.novedad_envios e where e.cuenta = n.cuenta and e.empresa = n.empresa
          and e.novedad = n.id and e.estado in ('enviando', 'enviada'))
        and not exists (select 1 from public.novedad_auto x where x.cuenta = n.cuenta and x.empresa = n.empresa
          and x.novedad = n.id and x.modo = c.modo)
    )
    select p.*,
      case when p.previas > 0 then 'segunda_novedad'
           when (p.nombre_novedad ilike '%rehus%' or p.nombre_novedad ilike '%neg%recibir%')
             and (p.estado_previo ilike '%transito%' or p.estado_previo ilike '%tránsito%') then 'rehusa_sin_reparto'
      end as regla,
      g.nombre_destinatario, g.direccion_destinatario, g.telefonos_destinatario
    from pend p
    left join lateral (select v.nombre_destinatario, v.direccion_destinatario, v.telefonos_destinatario
      from public.v_guias v where v.cuenta = p.cuenta and v.guia = p.guia and not v.anulada limit 1) g on true
  loop
    continue when r.regla is null;
    v_det := null; v_env := null;
    if r.regla = 'rehusa_sin_reparto' then
      -- La solución de nuevo intento más usada de esa transportadora (la que pide fecha y datos de entrega).
      select * into s from public.novedad_soluciones
       where cuenta = r.cuenta and transportadora_efficommerce = r.transportadora_efficommerce and pide_entrega
       order by veces desc limit 1;
    else
      select * into s from public.novedad_soluciones
       where cuenta = r.cuenta and transportadora_efficommerce = r.transportadora_efficommerce and not pide_entrega
         and nombre_solucion ilike '%devol%'
       order by veces desc limit 1;
    end if;
    if s is null then v_det := 'No hay en el catálogo una solución de ' ||
      case r.regla when 'rehusa_sin_reparto' then 'nuevo intento' else 'devolución' end || ' para esta transportadora';
    end if;

    v_fecha := ((now() + make_interval(mins => r.tz_offset_min))::date) + 1;
    if extract(dow from v_fecha) = 0 then v_fecha := v_fecha + 1; end if;
    v_tel := left(btrim(coalesce(r.telefonos_destinatario, '')), 40);
    if v_det is null and r.regla = 'rehusa_sin_reparto' and (
      btrim(coalesce(r.nombre_destinatario, '')) = '' or btrim(coalesce(r.direccion_destinatario, '')) = '' or char_length(v_tel) < 7) then
      v_det := 'La guía no tiene completos quién recibe, dirección o teléfono';
    end if;

    if r.modo = 'activo' and v_det is null then
      begin
        insert into public.novedad_envios (cuenta, empresa, novedad, id_solucion, nombre_solucion, gestion, fecha_nueva_entrega,
          destinatario, direccion, telefonos, usuario_email)
        values (r.cuenta, r.empresa, r.id, s.id_solucion, s.nombre_solucion,
          case r.regla
            when 'rehusa_sin_reparto' then 'La guía no salió a reparto antes de reportar que el cliente se rehúsa: el cliente no recibió visita. Por favor realizar un nuevo intento de entrega.'
            else 'Segunda novedad en la misma guía: se solicita la devolución.' end,
          case when s.pide_entrega then v_fecha end,
          case when s.pide_entrega then left(btrim(r.nombre_destinatario), 50) end,
          case when s.pide_entrega then left(btrim(r.direccion_destinatario), 100) end,
          case when s.pide_entrega then v_tel end,
          'regla automática')
        returning id into v_env;
        perform net.http_post(
          url := public.effi_functions_url() || 'novedades?accion=enviar&id=' || v_env,
          headers := jsonb_build_object('Content-Type', 'application/json',
            'x-sync-token', (select decrypted_secret from vault.decrypted_secrets where name = 'effi_sync_token')),
          body := '{}'::jsonb, timeout_milliseconds := 30000);
        n_env := n_env + 1;
      exception when unique_violation then
        v_det := 'Ya se estaba enviando una solución';
      end;
    elsif v_det is null then
      n_prev := n_prev + 1;
    end if;
    if v_det is not null then n_err := n_err + 1; end if;

    insert into public.novedad_auto (cuenta, empresa, novedad, guia, nombre_novedad, transportadora, ciudad, regla, accion, modo,
      id_solucion, nombre_solucion, envio_id, detalle)
    values (r.cuenta, r.empresa, r.id, r.guia, r.nombre_novedad, r.nombre_transportadora_efficommerce, r.nombre_ciudad_destinatario,
      r.regla, case r.regla when 'rehusa_sin_reparto' then 'reintentar' else 'devolver' end, r.modo,
      s.id_solucion, s.nombre_solucion, v_env, v_det)
    on conflict do nothing;
  end loop;
  return jsonb_build_object('vista_previa', n_prev, 'enviadas', n_env, 'sin_aplicar', n_err);
end $$;
revoke all on function public.novedades_auto_evaluar() from public, anon, authenticated;
grant execute on function public.novedades_auto_evaluar() to service_role;

-- Solo el dueño cambia el modo.
create function public.novedad_reglas_modo(p_cuenta text, p_modo text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.app_es_owner() then raise exception 'Solo el dueño puede cambiar las reglas automáticas'; end if;
  if p_modo not in ('apagado', 'vista_previa', 'activo') then raise exception 'Modo no válido'; end if;
  insert into public.novedad_reglas_config (cuenta, modo, cambiado_por, cambiado_en)
  values (p_cuenta, p_modo, (select email from auth.users where id = auth.uid()), now())
  on conflict (cuenta) do update set modo = excluded.modo, cambiado_por = excluded.cambiado_por, cambiado_en = now();
end $$;
revoke all on function public.novedad_reglas_modo(text, text) from public, anon;
grant execute on function public.novedad_reglas_modo(text, text) to authenticated;

-- Lo que ve el panel: el modo y las últimas decisiones (30 días).
create function public.novedad_reglas_ver(p_cuenta text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when p_cuenta = any (public.app_cuentas_visibles('novedades')) then jsonb_build_object(
    'modo', (select modo from public.novedad_reglas_config where cuenta = p_cuenta),
    'es_owner', public.app_es_owner(),
    'decisiones', coalesce((select jsonb_agg(to_jsonb(x) order by x.creado_en desc) from (
      select a.guia, a.nombre_novedad, a.transportadora, a.ciudad, a.regla, a.accion, a.modo, a.nombre_solucion, a.detalle,
        a.creado_en, e.estado as envio_estado, e.mensaje as envio_mensaje
      from public.novedad_auto a
      left join public.novedad_envios e on e.id = a.envio_id
      where a.cuenta = p_cuenta and a.creado_en >= now() - interval '30 days'
      order by a.creado_en desc limit 200) x), '[]'::jsonb)) end;
$$;
revoke all on function public.novedad_reglas_ver(text) from public, anon;
grant execute on function public.novedad_reglas_ver(text) to authenticated;

select cron.schedule('novedades-reglas', '*/15 * * * *', $c$ select public.novedades_auto_evaluar(); $c$);
