-- Guatemala: habilita la creación (guías de las remisiones que sube iComfly) en las cuentas de Guatemala, igual que en
-- Colombia. No cambia el modo: en Manual solo crea cuando el dueño pulsa "Pasar de remisión a guía" o "Ejecutar ahora".
-- Aprobado por David el 14-dic-2026.
insert into public.auto_config (cuenta, creacion_habilitada)
select slug, true from public.effi_accounts where pais = 'GT'
on conflict (cuenta) do update set creacion_habilitada = true;
