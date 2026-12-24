-- AVES R15D rc3.22.9 — sunucu düzeltmeleri. Hazırlayan: Alpbirtan Avcı
-- 1) Yazma yetkisi olan (teknik müdür / yönetici) başkasının VAR OLAN denetimini ve maddesini "ekle ya da güncelle"
--    ile gönderebilir. Yeni kayıt açamaz; bitmemiş denetimi görememe kuralı (89) aynen sürer.
-- 2) 24 saatlik düzeltme süresi, verinin sunucuya ulaştığı andan değil "tamamlandı" tuşuna basıldığı andan başlar
--    (cihaz saati ileriyse sunucu saati geçerli).
-- 3) Oturumsuz (anon) istemci, yetki yardımcı işlevlerini çağıramaz.
-- Geri alma: "aves92 ..." politikalarını drop etmek ve 91'deki aves_duzenleme_suresi() gövdesini geri yüklemek yeterlidir.
begin;

create or replace function public.aves_yazilabilir_denetim_mi(p_denetim_id uuid)
returns boolean language sql stable security definer set search_path = public, auth, pg_temp set row_security = off as $$
  select exists (select 1 from public.denetimler d where d.id = p_denetim_id and public.aves_denetim_yazabilir_mi(d.olusturan_email))
$$;
create or replace function public.aves_yazilabilir_madde_mi(p_satir_id uuid, p_denetim_id uuid)
returns boolean language sql stable security definer set search_path = public, auth, pg_temp set row_security = off as $$
  select exists (
    select 1 from public.saha_kontrol s join public.denetimler d on d.id = s.denetim_id
    where s.id = p_satir_id and s.denetim_id = p_denetim_id
      and d.denetim_durumu in ('Devam Ediyor', 'Gözden Geçirme') and public.aves_denetim_yazabilir_mi(d.olusturan_email))
$$;
revoke all on function public.aves_yazilabilir_denetim_mi(uuid), public.aves_yazilabilir_madde_mi(uuid, uuid) from public, anon;
grant execute on function public.aves_yazilabilir_denetim_mi(uuid), public.aves_yazilabilir_madde_mi(uuid, uuid) to authenticated;

drop policy if exists "aves92 yazan denetim upsert" on public.denetimler;
create policy "aves92 yazan denetim upsert" on public.denetimler for insert to authenticated
with check (public.aves_yazilabilir_denetim_mi(id));
drop policy if exists "aves92 yazan saha upsert" on public.saha_kontrol;
create policy "aves92 yazan saha upsert" on public.saha_kontrol for insert to authenticated
with check (public.aves_yazilabilir_madde_mi(id, denetim_id));

create or replace function public.aves_duzenleme_suresi()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
  a text;
  v_degisti boolean := false;
begin
  if tg_op = 'INSERT' then
    new.ilk_tamamlanma_at := case when new.denetim_durumu = 'Çalışma Tamamlandı'
      then least(now(), coalesce(new.calisma_tamamlandi_at, now())) end;
    return new;
  end if;
  new.ilk_tamamlanma_at := old.ilk_tamamlanma_at;
  if new.ilk_tamamlanma_at is null and new.denetim_durumu = 'Çalışma Tamamlandı' then
    new.ilk_tamamlanma_at := least(now(), coalesce(new.calisma_tamamlandi_at, now()));
  end if;
  if current_user = 'authenticated' and old.ilk_tamamlanma_at is not null
     and now() >= old.ilk_tamamlanma_at + interval '24 hours'
     and not public.aves_tum_denetimleri_gorebilir_mi()
  then
    foreach a in array array[
      'denetim_form_kayitlari', 'teknik_dosya_kayitlari', 'seri_numaralari',
      'musteri_unvani', 'firma_adresi', 'denetim_adresi', 'asansor_seri_no', 'asansor_kimlik_no', 'dosya_no', 'denetim_tarihi',
      'beyan_yuku_kg', 'kapasite_kisi', 'beyan_hizi_ms', 'durak_sayisi', 'bina_asansor_sayisi',
      'denetimi_yapan', 'ana_standart', 'ek_standartlar', 'modul', 'denetim_turu', 'kontrol_profili',
      'tahrik_tipi', 'makine_dairesi_tipi', 'aski_tipi', 'kabin_giris_duzeni', 'kabin_kapi_acilma_tipi']
    loop
      if to_jsonb(new) -> a is distinct from to_jsonb(old) -> a then v_degisti := true; end if;
    end loop;
    -- Süre dolduktan sonra yalnız "değişiklik içermeyen kapanış" kabul edilir.
    if new.denetim_durumu <> 'Çalışma Tamamlandı' or v_degisti then
      raise exception 'AVES_SURE_DOLDU: tamamlanan denetimin 24 saatlik düzeltme süresi doldu' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

-- Tetikleyici işlevlerinin çalışması için çağırma yetkisi gerekmez.
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in (
      'aves_atanan_denetim_mi', 'aves_atanan_maddesi_mi', 'aves_denetim_icerigi_acik', 'aves_silineni_arsivle',
      'aves_silineni_kaydet', 'aves_silinmis_mi', 'aves_takip_onayi_tuket', 'aves_yoneticiye_kapali')
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;

commit;
