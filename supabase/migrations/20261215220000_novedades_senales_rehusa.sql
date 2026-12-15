-- ⚠️ Novedades → «Señales de visita falsa»: para las novedades de tipo «se rehúsa / se negó a recibir» de los últimos
-- p_dias días, busca en el historial de estados de Effi señales de que el mensajero no fue. Solo lee.
-- - hora: hora local en que la transportadora reportó la novedad.
-- - reparto_mismo_dia: la guía pasó por un estado «reparto» ese mismo día antes de la novedad.
-- - en_bloque: 3 o más novedades del mismo tipo, misma transportadora y misma ciudad en menos de 10 minutos.
-- - entregada_despues: la guía terminó entregada (el cliente sí la recibió en otro intento).
create function public.novedades_senales_rehusa(p_cuentas text[], p_dias int default 90)
returns jsonb
language sql stable security invoker set search_path = '' set timezone = 'UTC' as $$
  with n as (
    select distinct on (nv.cuenta, nv.guia)
      nv.cuenta, nv.guia, nv.id_guia, nv.nombre_novedad,
      coalesce(nv.nombre_transportadora_efficommerce, '—') as transportadora,
      coalesce(nv.nombre_ciudad_destinatario, '—') as ciudad,
      nv.fecha_trans as en_utc,
      coalesce(nv.fecha_trans_transportadora, (nv.fecha_trans + make_interval(mins => a.tz_offset_min))::timestamp) as en_local
    from public.effi_novedades nv
    join public.effi_accounts a on a.slug = nv.cuenta
    where nv.t_novedad = 2 and nv.vigente is not false and nv.guia is not null
      and (nv.nombre_novedad ilike '%rehus%' or nv.nombre_novedad ilike '%neg%recibir%')
      and (p_cuentas is null or nv.cuenta = any (p_cuentas))
      and nv.fecha_trans >= now() - make_interval(days => p_dias)
    order by nv.cuenta, nv.guia, nv.fecha_trans
  ), s as (
    select n.*,
      extract(hour from n.en_local)::int as hora,
      exists (
        select 1 from public.effi_guia_estados e
        where e.cuenta = n.cuenta and e.guia = n.guia
          and e.fecha_hist_est <= n.en_utc and e.fecha_hist_est >= n.en_utc - interval '14 hours'
          and coalesce(e.estado_new_efficommerce, e.estado_new) ilike '%reparto%'
      ) as reparto_mismo_dia,
      (select coalesce(e.estado_new_efficommerce, e.estado_new) from public.effi_guia_estados e
        where e.cuenta = n.cuenta and e.guia = n.guia and e.fecha_hist_est < n.en_utc
        order by e.fecha_hist_est desc limit 1) as estado_previo,
      (select count(*) from n m where m.cuenta = n.cuenta and m.transportadora = n.transportadora and m.ciudad = n.ciudad
        and abs(extract(epoch from (m.en_utc - n.en_utc))) <= 600) >= 3 as en_bloque,
      exists (select 1 from public.v_guias g where g.cuenta = n.cuenta and g.guia = n.guia and not g.anulada
        and g.estado_u = 'ENTREGADO') as entregada_despues,
      exists (select 1 from public.v_guias g where g.cuenta = n.cuenta and g.guia = n.guia and not g.anulada
        and g.estado_u = 'DEVOLUCION') as devuelta
    from n
  )
  select jsonb_build_object(
    'total', (select count(*) from s),
    'con_historial', (select count(*) from s where estado_previo is not null),
    'reparto_mismo_dia', (select count(*) from s where reparto_mismo_dia),
    'sin_reparto_mismo_dia', (select count(*) from s where not reparto_mismo_dia and estado_previo is not null),
    'en_bloque', (select count(*) from s where en_bloque),
    'entregadas', (select count(*) from s where entregada_despues),
    'devueltas', (select count(*) from s where devuelta),
    'por_hora', (select coalesce(jsonb_agg(jsonb_build_object('hora', hora, 'n', c) order by hora), '[]') from
      (select hora, count(*) c from s group by hora) h),
    'estado_previo', (select coalesce(jsonb_agg(jsonb_build_object('estado', estado, 'n', c) order by c desc), '[]') from
      (select coalesce(estado_previo, 'Sin historial') estado, count(*) c from s group by 1 order by 2 desc limit 10) e),
    'por_transportadora', (select coalesce(jsonb_agg(jsonb_build_object('transportadora', transportadora, 'n', c,
        'sin_reparto', sr, 'en_bloque', b, 'entregadas', en, 'devueltas', dv) order by c desc), '[]') from
      (select transportadora, count(*) c, count(*) filter (where not reparto_mismo_dia and estado_previo is not null) sr,
         count(*) filter (where en_bloque) b, count(*) filter (where entregada_despues) en, count(*) filter (where devuelta) dv
       from s group by 1) t),
    'por_ciudad', (select coalesce(jsonb_agg(jsonb_build_object('ciudad', ciudad, 'n', c, 'sin_reparto', sr,
        'en_bloque', b) order by c desc), '[]') from
      (select ciudad, count(*) c, count(*) filter (where not reparto_mismo_dia and estado_previo is not null) sr,
         count(*) filter (where en_bloque) b from s group by 1 order by 2 desc limit 12) ci)
  );
$$;
revoke all on function public.novedades_senales_rehusa(text[], int) from public, anon;
grant execute on function public.novedades_senales_rehusa(text[], int) to authenticated;
