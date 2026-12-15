-- Reglas de novedades: las segundas novedades de dirección y de «coordinar la entrega» ya no se devuelven solas;
-- siguen en la bandeja porque iComfly le escribe al cliente.
delete from public.novedad_auto where modo = 'vista_previa';
create or replace function public.novedades_auto_evaluar() returns jsonb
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
        and (c.modo <> 'activo' or n.fecha_trans >= c.cambiado_en)
        and not exists (select 1 from public.novedad_envios e where e.cuenta = n.cuenta and e.empresa = n.empresa
          and e.novedad = n.id and e.estado in ('enviando', 'enviada'))
        and not exists (select 1 from public.novedad_auto x where x.cuenta = n.cuenta and x.empresa = n.empresa
          and x.novedad = n.id and x.modo = c.modo)
    )
    select p.*,
      case when (p.nombre_novedad ilike '%rehus%' or p.nombre_novedad ilike '%neg%recibir%') then
             case when p.previas = 0 then 'rehusa_primera' end  -- si ya tuvo otra novedad, la llama la asesora
           -- Dirección y «coordinar la entrega» no se devuelven solas: iComfly ya le escribe al cliente (David, 15-dic).
           when p.previas > 0 and not (p.nombre_novedad ilike '%direcc%' or p.nombre_novedad ilike '%coordin%'
             or p.nombre_novedad ilike '%otra ciudad%' or p.nombre_novedad ilike '%faltan datos%') then 'segunda_novedad'
      end as regla,
      (p.estado_previo ilike '%transito%' or p.estado_previo ilike '%tránsito%') as sin_reparto,
      g.nombre_destinatario, g.direccion_destinatario, g.telefonos_destinatario
    from pend p
    left join lateral (select v.nombre_destinatario, v.direccion_destinatario, v.telefonos_destinatario
      from public.v_guias v where v.cuenta = p.cuenta and v.guia = p.guia and not v.anulada limit 1) g on true
  loop
    continue when r.regla is null;
    v_det := null; v_env := null;
    if r.regla = 'rehusa_primera' then
      -- La solución de nuevo intento más usada de esa transportadora (la que pide fecha y datos de entrega).
      select * into s from public.novedad_soluciones
       where cuenta = r.cuenta and transportadora_efficommerce = r.transportadora_efficommerce and pide_entrega
         and nombre_solucion ilike '%ofrecer%'
       order by veces desc limit 1;
    else
      select * into s from public.novedad_soluciones
       where cuenta = r.cuenta and transportadora_efficommerce = r.transportadora_efficommerce and not pide_entrega
         and nombre_solucion ilike '%devol%'
       order by veces desc limit 1;
    end if;
    if s is null then v_det := 'No hay en el catálogo una solución de ' ||
      case r.regla when 'rehusa_primera' then 'nuevo intento' else 'devolución' end || ' para esta transportadora';
    end if;

    v_fecha := ((now() + make_interval(mins => r.tz_offset_min))::date) + 1;
    if extract(dow from v_fecha) = 0 then v_fecha := v_fecha + 1; end if;
    v_tel := left(btrim(coalesce(r.telefonos_destinatario, '')), 40);
    if v_det is null and r.regla = 'rehusa_primera' and (
      btrim(coalesce(r.nombre_destinatario, '')) = '' or btrim(coalesce(r.direccion_destinatario, '')) = '' or char_length(v_tel) < 7) then
      v_det := 'La guía no tiene completos quién recibe, dirección o teléfono';
    end if;

    if r.modo = 'activo' and v_det is null then
      begin
        insert into public.novedad_envios (cuenta, empresa, novedad, id_solucion, nombre_solucion, gestion, fecha_nueva_entrega,
          destinatario, direccion, telefonos, usuario_email)
        values (r.cuenta, r.empresa, r.id, s.id_solucion, s.nombre_solucion,
          case r.regla
            when 'rehusa_primera' then case when r.sin_reparto
              then 'La guía no salió a reparto antes de reportar que el cliente se rehúsa: el cliente no recibió visita. Por favor realizar un nuevo intento de entrega.'
              else 'Cliente reportado como que se rehúsa a recibir: por favor realizar un nuevo intento de entrega.' end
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
      id_solucion, nombre_solucion, envio_id, detalle, sin_reparto)
    values (r.cuenta, r.empresa, r.id, r.guia, r.nombre_novedad, r.nombre_transportadora_efficommerce, r.nombre_ciudad_destinatario,
      r.regla, case r.regla when 'rehusa_primera' then 'reintentar' else 'devolver' end, r.modo,
      s.id_solucion, s.nombre_solucion, v_env, v_det, coalesce(r.sin_reparto, false))
    on conflict do nothing;
  end loop;
  return jsonb_build_object('vista_previa', n_prev, 'enviadas', n_env, 'sin_aplicar', n_err);
end $$;


