-- AVES R15D rc3.22.4 — migration 89 incelemesinin düzeltmeleri
-- 1) 24 saat dolduktan sonra kapanışla birlikte içerik ve künye değiştirilemez.
-- 2) Takip başkasındayken ilk denetçi teknik dosya kaydını, fotoğrafı ve PDF'i de değiştiremez.
-- 3) Silinen denetim 30 gün saklanır; yönetim geri yükleyebilir.
-- Geri alma: trg_zz_aves_takip_dosya, trg_00_aves_arsivle tetikleyicileri ve "aves91 ..." politikaları drop edilir.
begin;

create or replace function public.aves_duzenleme_suresi()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
  a text;
  v_degisti boolean := false;
begin
  if tg_op = 'INSERT' then
    new.ilk_tamamlanma_at := case when new.denetim_durumu = 'Çalışma Tamamlandı' then now() end;
    return new;
  end if;
  new.ilk_tamamlanma_at := old.ilk_tamamlanma_at;
  if new.ilk_tamamlanma_at is null and new.denetim_durumu = 'Çalışma Tamamlandı' then new.ilk_tamamlanma_at := now(); end if;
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

create or replace function public.aves_takip_yazan_siniri()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare v_atanan text; v_alanlar text[]; a text;
begin
  if current_user <> 'authenticated' or public.aves_tum_denetimleri_gorebilir_mi() then return new; end if;
  if tg_table_name = 'denetimler' then
    v_atanan := old.takip_atanan_email;
    v_alanlar := array['denetim_durumu', 'denetim_form_kayitlari', 'teknik_dosya_kayitlari', 'seri_numaralari'];
  else
    select d.takip_atanan_email into v_atanan from public.denetimler d where d.id = new.denetim_id;
    v_alanlar := array['durum', 'aciklama', 'olcum_degerleri', 'olcu1_degeri', 'olcu2_degeri'];
  end if;
  if coalesce(v_atanan, '') = '' or lower(v_atanan) = public.aves_oturum_emaili() then return new; end if;
  foreach a in array v_alanlar loop
    if to_jsonb(new) -> a is distinct from to_jsonb(old) -> a then
      raise exception 'AVES_TAKIP_BASKASINDA: takip denetimi başka mühendise atandı' using errcode = '23514';
    end if;
  end loop;
  return new;
end $$;

-- Fotoğraf, teknik PDF ve depo nesneleri. Tamamlanmış kayıt mevcut kurallara bırakılır (arşiv temizliği).
create or replace function public.aves_takip_baskasinda(p_denetim_id uuid)
returns boolean language sql stable security definer set search_path = public, auth, pg_temp set row_security = off as $$
  select not public.aves_tum_denetimleri_gorebilir_mi() and exists (
    select 1 from public.denetimler d where d.id = p_denetim_id
      and coalesce(d.takip_atanan_email, '') <> '' and lower(d.takip_atanan_email) <> public.aves_oturum_emaili()
      and d.denetim_durumu <> 'Çalışma Tamamlandı')
$$;
revoke all on function public.aves_takip_baskasinda(uuid) from public, anon;
grant execute on function public.aves_takip_baskasinda(uuid) to authenticated;

create or replace function public.aves_takip_dosya_siniri()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  if tg_op = 'DELETE' then v_id := old.denetim_id; else v_id := new.denetim_id; end if;
  if current_user = 'authenticated' and public.aves_takip_baskasinda(v_id) then
    raise exception 'AVES_TAKIP_BASKASINDA: takip denetimi başka mühendise atandı' using errcode = '23514';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['denetim_fotograflari', 'denetim_teknik_pdf'] loop
    execute format('drop trigger if exists trg_zz_aves_takip_dosya on public.%I', t);
    execute format('create trigger trg_zz_aves_takip_dosya before insert or update or delete on public.%I for each row execute function public.aves_takip_dosya_siniri()', t);
  end loop;
end $$;

drop policy if exists "aves91 takip ekleme" on storage.objects;
create policy "aves91 takip ekleme" on storage.objects as restrictive for insert to authenticated
with check (bucket_id not in ('denetim-fotograflari', 'denetim-teknik-dosyalari')
            or not public.aves_takip_baskasinda(public.aves_uuid_veya_null(split_part(name, '/', 1))));
drop policy if exists "aves91 takip guncelleme" on storage.objects;
create policy "aves91 takip guncelleme" on storage.objects as restrictive for update to authenticated
using (bucket_id not in ('denetim-fotograflari', 'denetim-teknik-dosyalari')
       or not public.aves_takip_baskasinda(public.aves_uuid_veya_null(split_part(name, '/', 1))));
drop policy if exists "aves91 takip silme" on storage.objects;
create policy "aves91 takip silme" on storage.objects as restrictive for delete to authenticated
using (bucket_id not in ('denetim-fotograflari', 'denetim-teknik-dosyalari')
       or not public.aves_takip_baskasinda(public.aves_uuid_veya_null(split_part(name, '/', 1))));

-- Silinen denetimin 30 günlük kopyası. Doğrudan okunamaz; yalnız aşağıdaki işlevlerle.
create table if not exists public.silinen_denetim_arsivi (
  denetim_id uuid primary key,
  silindi_at timestamptz not null default now(),
  silen_email text,
  icerik jsonb not null
);
alter table public.silinen_denetim_arsivi enable row level security;
revoke all on public.silinen_denetim_arsivi from anon, authenticated;

-- Silinmeden ÖNCE çalışır: bağlı satırlar (cascade ile gidecek olan bütün tablolar) henüz yerindedir.
-- Depo dosyaları veritabanı silmesinden etkilenmez.
create or replace function public.aves_silineni_arsivle()
returns trigger language plpgsql security definer set search_path = public, pg_temp set row_security = off as $$
declare
  r record;
  v_satirlar jsonb;
  v_bagli jsonb := '[]'::jsonb;
begin
  delete from public.silinen_denetim_arsivi where silindi_at < now() - interval '30 days';
  for r in
    select format('%I.%I', n.nspname, k.relname) as tablo, a.attname as kolon
    from pg_constraint c
    join pg_class k on k.oid = c.conrelid
    join pg_namespace n on n.oid = k.relnamespace
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.contype = 'f' and c.confrelid = 'public.denetimler'::regclass and c.confdeltype = 'c' and cardinality(c.conkey) = 1
    order by (k.relname = 'saha_kontrol') desc, k.relname  -- geri yüklemede önce maddeler
  loop
    execute format('select coalesce(jsonb_agg(to_jsonb(t)), ''[]''::jsonb) from %s t where t.%I = $1', r.tablo, r.kolon)
      into v_satirlar using old.id;
    v_bagli := v_bagli || jsonb_build_object('tablo', r.tablo, 'satirlar', v_satirlar);
  end loop;
  insert into public.silinen_denetim_arsivi (denetim_id, silen_email, icerik)
  values (old.id, public.aves_oturum_emaili(), jsonb_build_object('denetim', to_jsonb(old), 'bagli', v_bagli))
  on conflict (denetim_id) do update set silindi_at = now(), silen_email = excluded.silen_email, icerik = excluded.icerik;
  return old;
end $$;
drop trigger if exists trg_00_aves_arsivle on public.denetimler;
create trigger trg_00_aves_arsivle before delete on public.denetimler
for each row execute function public.aves_silineni_arsivle();

create or replace function public.aves_silinen_denetim_listesi()
returns table (id uuid, silindi_at timestamptz, silen_email text, olusturan_email text, musteri_unvani text, asansor_seri_no text)
language sql stable security definer set search_path = public, auth, pg_temp set row_security = off as $$
  select a.denetim_id, a.silindi_at, a.silen_email, a.icerik -> 'denetim' ->> 'olusturan_email',
         a.icerik -> 'denetim' ->> 'musteri_unvani', a.icerik -> 'denetim' ->> 'asansor_seri_no'
  from public.silinen_denetim_arsivi a
  where public.aves_tum_denetimleri_gorebilir_mi() and a.silindi_at >= now() - interval '30 days'
  order by a.silindi_at desc
$$;

-- Kayıtlar arşivlendikleri gibi geri konur: tablo tetikleyicileri (kimlik, süre, takip onayı) bu işlem
-- boyunca kapatılır; yoksa geri yükleyen kişi sahip/son değiştiren olur ve yeni bir takip onayı harcanır.
-- Hata olursa kapatma da geri alınır. Yabancı anahtar denetimleri açık kalır.
create or replace function public.aves_silinen_geri_yukle(p_id uuid)
returns void language plpgsql security definer set search_path = public, auth, pg_temp set row_security = off as $$
declare
  v_icerik jsonb;
  b jsonb;
  v_tablo text;
  v_kolonlar text;
begin
  if not public.aves_tum_denetimleri_gorebilir_mi() then
    raise exception 'Geri yükleme yetkisi yok' using errcode = '42501';
  end if;
  select icerik into v_icerik from public.silinen_denetim_arsivi
  where denetim_id = p_id and silindi_at >= now() - interval '30 days';
  if not found then raise exception 'Geri yüklenecek kayıt bulunamadı' using errcode = 'P0002'; end if;

  for b in
    select jsonb_build_object('tablo', 'public.denetimler', 'satirlar', jsonb_build_array(v_icerik -> 'denetim'))
    union all
    select value from jsonb_array_elements(v_icerik -> 'bagli')
  loop
    continue when jsonb_array_length(b -> 'satirlar') = 0;
    v_tablo := b ->> 'tablo';
    -- Yalnız arşivde bulunan kolonlar: sonradan eklenen kolon varsayılan değerini alır.
    select string_agg(quote_ident(attname), ', ' order by attnum) into v_kolonlar
    from pg_attribute where attrelid = v_tablo::regclass and attnum > 0 and not attisdropped and attgenerated = ''
      and (b -> 'satirlar' -> 0) ? attname;
    execute format('alter table %s disable trigger user', v_tablo);
    execute format('insert into %1$s (%2$s) overriding system value select %2$s from jsonb_populate_recordset(null::%1$s, $1)',
                   v_tablo, v_kolonlar) using b -> 'satirlar';
    execute format('alter table %s enable trigger user', v_tablo);
  end loop;

  delete from public.silinen_denetimler where id = p_id;
  delete from public.silinen_denetim_arsivi where denetim_id = p_id;
end $$;

revoke all on function public.aves_silinen_denetim_listesi() from public, anon;
revoke all on function public.aves_silinen_geri_yukle(uuid) from public, anon;
grant execute on function public.aves_silinen_denetim_listesi(), public.aves_silinen_geri_yukle(uuid) to authenticated;

commit;
