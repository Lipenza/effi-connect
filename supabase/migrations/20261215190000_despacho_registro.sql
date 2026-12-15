-- ⏱ Despacho y 🙋 Requiere humano: registro de cada revisión (resumen por cuenta y errores) para verlos en el panel.
create table public.vigia_corridas (
  id bigint generated always as identity primary key,
  tipo text not null,          -- despacho | humano
  en timestamptz not null default now(),
  resumen jsonb
);
alter table public.vigia_corridas enable row level security;

create function public.vigia_registrar(p_tipo text, p_resumen jsonb) returns void
language sql security definer set search_path = '' as $$
  insert into public.vigia_corridas (tipo, resumen) values (p_tipo, p_resumen);
  delete from public.vigia_corridas where en < now() - interval '3 days';
$$;
revoke all on function public.vigia_registrar(text, jsonb) from public, anon, authenticated;
grant execute on function public.vigia_registrar(text, jsonb) to service_role;

-- La última corrida (solo el dueño ve el detalle de errores).
create function public.vigia_ultima(p_tipo text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when public.app_es_owner() then
    (select jsonb_build_object('en', c.en, 'resumen', c.resumen) from public.vigia_corridas c where c.tipo = p_tipo order by c.id desc limit 1)
  end;
$$;
revoke all on function public.vigia_ultima(text) from public, anon;
grant execute on function public.vigia_ultima(text) to authenticated;
