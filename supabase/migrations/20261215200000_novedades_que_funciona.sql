-- ⚠️ Novedades → «Qué funciona»: del histórico, qué pasa con cada tipo de novedad por transportadora, para decidir
-- cuándo vale reintentar y cuándo devolver. Solo lee (security invoker: cada quien ve sus cuentas por RLS).
-- Las tasas se miden sobre guías ya cerradas (entregadas o devueltas); las abiertas no cuentan.
-- Intento 1 = primera novedad de la guía; 2 = segunda o más. «Contestó» = la asesora llamó y el cliente contestó.
create function public.novedades_que_funciona(p_cuentas text[], p_desde date, p_hasta date)
returns table (
  cuenta text, novedad text, transportadora text,
  guias bigint, cerradas bigint, entregadas bigint, devueltas bigint,
  cerradas_1 bigint, entregadas_1 bigint, cerradas_2 bigint, entregadas_2 bigint,
  cerradas_contesto bigint, entregadas_contesto bigint, cerradas_sin_llamada bigint, entregadas_sin_llamada bigint,
  dias_a_entrega numeric
)
language sql stable security invoker set search_path = '' set timezone = 'UTC' as $$
  with n as (
    select nv.cuenta, nv.empresa, nv.id, nv.guia, nv.fecha_trans,
      coalesce(nv.nombre_novedad, 'Sin tipo') as novedad,
      coalesce(nv.nombre_transportadora_efficommerce, 'Sin transportadora') as transportadora,
      row_number() over (partition by nv.cuenta, nv.guia order by nv.fecha_trans, nv.id) as orden,
      a.tz_offset_min
    from public.effi_novedades nv
    join public.effi_accounts a on a.slug = nv.cuenta
    where nv.t_novedad = 2 and nv.vigente is not false and nv.guia is not null
      and (p_cuentas is null or nv.cuenta = any (p_cuentas))
  ), x as (
    select n.*, g.estado_u, g.fecha_estado_final,
      exists (select 1 from public.novedad_llamadas l where l.cuenta = n.cuenta and l.empresa = n.empresa
        and l.novedad = n.id and l.resultado = 'contesto') as contesto,
      exists (select 1 from public.novedad_llamadas l where l.cuenta = n.cuenta and l.empresa = n.empresa
        and l.novedad = n.id) as llamada
    from n
    left join public.v_guias g on g.cuenta = n.cuenta and g.guia = n.guia
    where (n.fecha_trans + make_interval(mins => n.tz_offset_min))::date between p_desde and p_hasta
  )
  select cuenta, novedad, transportadora,
    count(*),
    count(*) filter (where estado_u in ('ENTREGADO', 'DEVOLUCION')),
    count(*) filter (where estado_u = 'ENTREGADO'),
    count(*) filter (where estado_u = 'DEVOLUCION'),
    count(*) filter (where estado_u in ('ENTREGADO', 'DEVOLUCION') and orden = 1),
    count(*) filter (where estado_u = 'ENTREGADO' and orden = 1),
    count(*) filter (where estado_u in ('ENTREGADO', 'DEVOLUCION') and orden > 1),
    count(*) filter (where estado_u = 'ENTREGADO' and orden > 1),
    count(*) filter (where estado_u in ('ENTREGADO', 'DEVOLUCION') and contesto),
    count(*) filter (where estado_u = 'ENTREGADO' and contesto),
    count(*) filter (where estado_u in ('ENTREGADO', 'DEVOLUCION') and not llamada),
    count(*) filter (where estado_u = 'ENTREGADO' and not llamada),
    round((avg(extract(epoch from (fecha_estado_final - fecha_trans)) / 86400)
      filter (where estado_u = 'ENTREGADO' and fecha_estado_final > fecha_trans))::numeric, 1)
  from x group by 1, 2, 3 order by 4 desc;
$$;
revoke all on function public.novedades_que_funciona(text[], date, date) from public, anon;
grant execute on function public.novedades_que_funciona(text[], date, date) to authenticated;
