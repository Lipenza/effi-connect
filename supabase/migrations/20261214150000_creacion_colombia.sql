-- Colombia: el agente ya sabe hacer la guía de las remisiones que sube iComfly, con las reglas del dueño
-- (auto-convertir, guiasColombia). Se habilita la creación en las cuentas de Colombia que ya existen. Esto solo deja
-- escoger el modo Automático en el panel: el agente sigue en el modo que tenga (Vigilar) hasta que el dueño lo cambie.
-- Las cuentas de Guatemala se habilitan aparte cuando se conecten.
insert into public.auto_config (cuenta, creacion_habilitada)
select slug, true from public.effi_accounts where pais = 'CO'
on conflict (cuenta) do update set creacion_habilitada = true;
