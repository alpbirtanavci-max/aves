-- AVES R15D rc3.22.0 — erişim kuralları
-- 1) Yönetici/teknik müdür başkasının bitmemiş denetiminin içeriğini alamaz (liste bilgisi ayrı işlevle).
-- 2) İlk tamamlanmadan 24 saat sonra sahibi düzenleyemez. 3) Takip yönetici onayıyla açılır.
-- Mevcut politikalar değiştirilmez: restrictive politika ve tetikleyici eklenir.
-- Geri alma: "aves89 ..." politikalarını, trg_zz_aves_* tetikleyicilerini drop etmek yeterlidir.
begin;

alter table public.denetimler add column if not exists created_at timestamptz not null default now();
alter table public.denetimler add column if not exists ilk_tamamlanma_at timestamptz;
alter table public.saha_kontrol add column if not exists olusturan_email text;
update public.denetimler set ilk_tamamlanma_at = coalesce(calisma_tamamlandi_at, updated_at, now())
where denetim_durumu = 'Çalışma Tamamlandı' and ilk_tamamlanma_at is null;

create or replace function public.aves_yoneticiye_kapali(p_olusturan text, p_durum text, p_ilk timestamptz, p_atanan text)
returns boolean language sql stable security definer set search_path = public, auth, pg_temp as $$
  select public.aves_tum_denetimleri_gorebilir_mi()
     and lower(coalesce(p_olusturan, '')) <> public.aves_oturum_emaili()
     and lower(coalesce(p_atanan, '')) <> public.aves_oturum_emaili()
     and p_durum is distinct from 'Çalışma Tamamlandı'
     and p_ilk is null
$$;

-- Bağlı satırlar için: denetim yoksa (silinmişse) karar mevcut politikalara kalır.
create or replace function public.aves_denetim_icerigi_acik(p_denetim_id uuid)
returns boolean language sql stable security definer set search_path = public, auth, pg_temp set row_security = off as $$
  select coalesce((select not public.aves_yoneticiye_kapali(d.olusturan_email, d.denetim_durumu, d.ilk_tamamlanma_at, d.takip_atanan_email)
                   from public.denetimler d where d.id = p_denetim_id), true)
$$;

create or replace function public.aves_uuid_veya_null(p text)
returns uuid language sql immutable set search_path = pg_temp as $$
  select case when p ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p::uuid end
$$;

drop policy if exists "aves89 yonetici bitmemisi goremez" on public.denetimler;
create policy "aves89 yonetici bitmemisi goremez" on public.denetimler as restrictive for all to authenticated
using (not public.aves_yoneticiye_kapali(olusturan_email, denetim_durumu, ilk_tamamlanma_at, takip_atanan_email));

do $$
declare t text;
begin
  foreach t in array array['saha_kontrol', 'denetim_degisim_gecmisi', 'denetim_fotograflari', 'denetim_teknik_pdf'] loop
    execute format('drop policy if exists "aves89 yonetici bitmemisi goremez" on public.%I', t);
    execute format('create policy "aves89 yonetici bitmemisi goremez" on public.%I as restrictive for all to authenticated using (public.aves_denetim_icerigi_acik(denetim_id))', t);
  end loop;
end $$;

drop policy if exists "aves89 yonetici bitmemis dosyayi goremez" on storage.objects;
create policy "aves89 yonetici bitmemis dosyayi goremez" on storage.objects as restrictive for all to authenticated
using (bucket_id not in ('denetim-fotograflari', 'denetim-teknik-dosyalari')
       or public.aves_denetim_icerigi_acik(public.aves_uuid_veya_null(split_part(name, '/', 1))));

-- 24 saat kuralı. Ad "trg_zz_" ile başlar: mevcut alan kilitlerinden sonra çalışsın.
create or replace function public.aves_duzenleme_suresi()
returns trigger language plpgsql set search_path = public, pg_temp as $$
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
     and (new.denetim_durumu <> 'Çalışma Tamamlandı'
          or (old.denetim_durumu = 'Çalışma Tamamlandı' and (
                new.denetim_form_kayitlari is distinct from old.denetim_form_kayitlari
             or new.teknik_dosya_kayitlari is distinct from old.teknik_dosya_kayitlari
             or new.seri_numaralari is distinct from old.seri_numaralari)))
  then
    raise exception 'AVES_SURE_DOLDU: tamamlanan denetimin 24 saatlik düzeltme süresi doldu' using errcode = '23514';
  end if;
  return new;
end $$;

-- Sunucunun sahip olduğu alanlar, mevcut alan kilitleri satırı karşılaştırmadan ÖNCE geri alınır
-- (ad "trg_00_": ilk çalışır). İstemci "ekle ya da güncelle" gönderdiği için kimlik tetikleyicisi INSERT
-- aşamasında sahibi gönderen kişi yapar; geri alınmazsa sahiplik değişir ve atanan mühendis reddedilir.
create or replace function public.aves_ilk_tamamlanmayi_koru()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'authenticated' then new.ilk_tamamlanma_at := old.ilk_tamamlanma_at; end if;
  return new;
end $$;
drop trigger if exists trg_00_aves_ilk_tamamlanma on public.denetimler;
create trigger trg_00_aves_ilk_tamamlanma before update on public.denetimler
for each row execute function public.aves_ilk_tamamlanmayi_koru();

create or replace function public.aves_sahipligi_koru()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'authenticated' then
    new := jsonb_populate_record(new, (select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
      from jsonb_each(to_jsonb(old)) e where e.key in ('olusturan_email', 'olusturan_ad')));
  end if;
  return new;
end $$;
do $$
declare t text;
begin
  foreach t in array array['denetimler', 'saha_kontrol'] loop
    execute format('drop trigger if exists trg_00_aves_sahiplik on public.%I', t);
    execute format('create trigger trg_00_aves_sahiplik before update on public.%I for each row execute function public.aves_sahipligi_koru()', t);
  end loop;
end $$;

-- Atanan mühendisin "ekle ya da güncelle" isteği INSERT kuralından da geçmelidir.
-- Yalnız zaten var olan satır için izin verilir: atanan yeni denetim ya da madde oluşturamaz.
create or replace function public.aves_atanan_denetim_mi(p_denetim_id uuid)
returns boolean language sql stable security definer set search_path = public, auth, pg_temp set row_security = off as $$
  select public.aves_aktif_kullanici_mi() and exists (
    select 1 from public.denetimler d where d.id = p_denetim_id and lower(coalesce(d.takip_atanan_email, '')) = public.aves_oturum_emaili())
$$;
create or replace function public.aves_atanan_maddesi_mi(p_satir_id uuid, p_denetim_id uuid)
returns boolean language sql stable security definer set search_path = public, auth, pg_temp set row_security = off as $$
  select public.aves_atanan_denetim_mi(p_denetim_id) and exists (
    select 1 from public.saha_kontrol s where s.id = p_satir_id and s.denetim_id = p_denetim_id)
$$;
grant execute on function public.aves_atanan_denetim_mi(uuid), public.aves_atanan_maddesi_mi(uuid, uuid) to authenticated;
drop policy if exists "aves89 atanan denetim upsert" on public.denetimler;
create policy "aves89 atanan denetim upsert" on public.denetimler for insert to authenticated
with check (public.aves_atanan_denetim_mi(id));
drop policy if exists "aves89 atanan saha upsert" on public.saha_kontrol;
create policy "aves89 atanan saha upsert" on public.saha_kontrol for insert to authenticated
with check (public.aves_atanan_maddesi_mi(id, denetim_id));

-- Silinen denetim, mühendisin cihazında bekleyen gönderimle geri gelmesin. Yönetim yedekten geri yükleyebilir.
create table if not exists public.silinen_denetimler (
  id uuid primary key,
  silindi_at timestamptz not null default now()
);
alter table public.silinen_denetimler enable row level security;
revoke all on public.silinen_denetimler from anon, authenticated;

create or replace function public.aves_silineni_kaydet()
returns trigger language plpgsql security definer set search_path = public, pg_temp set row_security = off as $$
begin
  if tg_op = 'DELETE' then
    insert into public.silinen_denetimler (id) values (old.id) on conflict (id) do update set silindi_at = now();
  else
    delete from public.silinen_denetimler where id = new.id;
  end if;
  return null;
end $$;
drop trigger if exists trg_zz_aves_silinen on public.denetimler;
create trigger trg_zz_aves_silinen after insert or delete on public.denetimler
for each row execute function public.aves_silineni_kaydet();

create or replace function public.aves_silinmis_mi(p_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp set row_security = off as $$
  select exists (select 1 from public.silinen_denetimler s where s.id = p_id)
$$;
grant execute on function public.aves_silinmis_mi(uuid) to authenticated;

create or replace function public.aves_silineni_geri_getirme()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'authenticated' and not public.aves_tum_denetimleri_gorebilir_mi() and public.aves_silinmis_mi(new.id) then
    raise exception 'AVES_SILINMIS: bu denetim yönetici tarafından silindi' using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists trg_zz_aves_silineni_reddet on public.denetimler;
create trigger trg_zz_aves_silineni_reddet before insert on public.denetimler
for each row execute function public.aves_silineni_geri_getirme();

drop trigger if exists trg_zz_aves_duzenleme_suresi on public.denetimler;
create trigger trg_zz_aves_duzenleme_suresi before insert or update on public.denetimler
for each row execute function public.aves_duzenleme_suresi();

create or replace function public.aves_bagli_satir_suresi()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'authenticated' and not public.aves_tum_denetimleri_gorebilir_mi() and exists (
    select 1 from public.denetimler d where d.id = new.denetim_id and d.ilk_tamamlanma_at is not null
      and d.denetim_durumu <> 'Çalışma Tamamlandı' and now() >= d.ilk_tamamlanma_at + interval '24 hours')
  then
    raise exception 'AVES_SURE_DOLDU: tamamlanan denetimin 24 saatlik düzeltme süresi doldu' using errcode = '23514';
  end if;
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['saha_kontrol', 'denetim_fotograflari', 'denetim_teknik_pdf'] loop
    execute format('drop trigger if exists trg_zz_aves_bagli_satir_suresi on public.%I', t);
    execute format('create trigger trg_zz_aves_bagli_satir_suresi before insert or update on public.%I for each row execute function public.aves_bagli_satir_suresi()', t);
  end loop;
end $$;

-- Takip başkasına atanmışsa cevapları yalnız atanan (veya yönetim) değiştirir.
-- Yalnız cevap alanları karşılaştırılır: ilk gönderimin aynen tekrarı reddedilmez.
create or replace function public.aves_takip_yazan_siniri()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare v_atanan text; v_alanlar text[]; a text;
begin
  if current_user <> 'authenticated' or public.aves_tum_denetimleri_gorebilir_mi() then return new; end if;
  if tg_table_name = 'denetimler' then
    v_atanan := old.takip_atanan_email;
    v_alanlar := array['denetim_durumu', 'denetim_form_kayitlari', 'seri_numaralari'];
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

do $$
declare t text;
begin
  foreach t in array array['denetimler', 'saha_kontrol'] loop
    execute format('drop trigger if exists trg_zz_aves_takip_yazan on public.%I', t);
    execute format('create trigger trg_zz_aves_takip_yazan before update on public.%I for each row execute function public.aves_takip_yazan_siniri()', t);
  end loop;
end $$;

-- Takip talebi ve onayı.
create table if not exists public.takip_talepleri (
  id uuid primary key default gen_random_uuid(),
  kaynak_denetim_id uuid not null references public.denetimler(id) on delete cascade,
  kaynak_etiketi text,
  isteyen_email text not null,
  isteyen_ad text,
  istendi_at timestamptz not null default now(),
  durum text not null default 'bekliyor' check (durum in ('bekliyor', 'onaylandi', 'reddedildi', 'kullanildi')),
  atanan_email text,
  atanan_ad text,
  karar_veren text,
  karar_at timestamptz
);
create unique index if not exists takip_talepleri_tek_acik on public.takip_talepleri (kaynak_denetim_id) where durum in ('bekliyor', 'onaylandi');
alter table public.takip_talepleri enable row level security;
revoke all on public.takip_talepleri from anon;
grant select, insert, update on public.takip_talepleri to authenticated;

drop policy if exists "takip talebi okuma" on public.takip_talepleri;
create policy "takip talebi okuma" on public.takip_talepleri for select to authenticated
using (public.aves_aktif_kullanici_mi() and (public.aves_tum_denetimleri_gorebilir_mi()
  or lower(isteyen_email) = public.aves_oturum_emaili() or lower(coalesce(atanan_email, '')) = public.aves_oturum_emaili()));

drop policy if exists "takip talebi ekleme" on public.takip_talepleri;
create policy "takip talebi ekleme" on public.takip_talepleri for insert to authenticated
with check (public.aves_aktif_kullanici_mi() and lower(isteyen_email) = public.aves_oturum_emaili()
  and durum = 'bekliyor' and atanan_email is null
  and exists (select 1 from public.denetimler d where d.id = kaynak_denetim_id
              and d.denetim_durumu = 'Çalışma Tamamlandı' and lower(d.olusturan_email) = public.aves_oturum_emaili()));

drop policy if exists "takip talebi karar" on public.takip_talepleri;
create policy "takip talebi karar" on public.takip_talepleri for update to authenticated
using (public.aves_tum_denetimleri_gorebilir_mi()) with check (public.aves_tum_denetimleri_gorebilir_mi());

create or replace function public.aves_takip_onayi_iste()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare t public.takip_talepleri%rowtype;
begin
  if current_user <> 'authenticated' or new.takip_onceki_denetim_id is null or public.aves_tum_denetimleri_gorebilir_mi()
     or exists (select 1 from public.denetimler d where d.id = new.id) then
    return new;
  end if;
  select * into t from public.takip_talepleri
  where kaynak_denetim_id = new.takip_onceki_denetim_id and durum = 'onaylandi'
    and lower(isteyen_email) = public.aves_oturum_emaili();
  if not found then
    raise exception 'AVES_TAKIP_ONAYSIZ: takip denetimi için yönetici onayı yok' using errcode = '23514';
  end if;
  if t.atanan_email is not null and lower(t.atanan_email) <> public.aves_oturum_emaili() then
    new.takip_atanan_email := t.atanan_email;
    new.takip_atanan_ad := t.atanan_ad;
    new.takip_atama_at := coalesce(new.takip_atama_at, now());
  end if;
  return new;
end $$;

drop trigger if exists trg_zz_aves_takip_onayi on public.denetimler;
create trigger trg_zz_aves_takip_onayi before insert on public.denetimler
for each row execute function public.aves_takip_onayi_iste();

create or replace function public.aves_takip_onayi_tuket()
returns trigger language plpgsql security definer set search_path = public, pg_temp set row_security = off as $$
begin
  update public.takip_talepleri set durum = 'kullanildi'
  where kaynak_denetim_id = new.takip_onceki_denetim_id and durum = 'onaylandi';
  return null;
end $$;

drop trigger if exists trg_zz_aves_takip_onayi_tuket on public.denetimler;
create trigger trg_zz_aves_takip_onayi_tuket after insert on public.denetimler
for each row when (new.takip_onceki_denetim_id is not null) execute function public.aves_takip_onayi_tuket();

-- Yönetici listesi: içerik değil yalnız kimlik ve sayılar.
create or replace function public.aves_dolu_alan_sayisi(p jsonb)
returns integer language sql immutable set search_path = pg_temp as $$
  with recursive g(v) as (
    select p
    union all
    select c.value from g,
      lateral (select e.value from jsonb_each(case when jsonb_typeof(g.v) = 'object' then g.v else '{}'::jsonb end) e
               union all
               select a.value from jsonb_array_elements(case when jsonb_typeof(g.v) = 'array' then g.v else '[]'::jsonb end) a) c
  )
  select count(*)::int from g where jsonb_typeof(v) in ('string', 'number') and v #>> '{}' <> ''
$$;

create or replace function public.aves_devam_eden_denetimler()
returns table (id uuid, olusturan_email text, olusturan_ad text, musteri_unvani text, asansor_seri_no text, modul text,
               denetim_durumu text, created_at timestamptz, updated_at timestamptz, cevap_sayisi integer, foto_sayisi integer)
language sql stable security definer set search_path = public, auth, pg_temp set row_security = off as $$
  select d.id, d.olusturan_email, d.olusturan_ad, d.musteri_unvani, d.asansor_seri_no, d.modul, d.denetim_durumu, d.created_at, d.updated_at,
         (select count(*)::int from public.saha_kontrol s where s.denetim_id = d.id and s.durum is not null)
           + coalesce(public.aves_dolu_alan_sayisi(d.denetim_form_kayitlari -> 'forms'), 0),
         (select count(*)::int from public.denetim_fotograflari f where f.denetim_id = d.id)
  from public.denetimler d
  where public.aves_yoneticiye_kapali(d.olusturan_email, d.denetim_durumu, d.ilk_tamamlanma_at, d.takip_atanan_email)
  order by d.created_at desc
$$;

create or replace function public.aves_denetim_sil(p_id uuid)
returns void language plpgsql security definer set search_path = public, auth, pg_temp set row_security = off as $$
begin
  if not public.aves_tum_denetimleri_gorebilir_mi() then
    raise exception 'Denetim silme yetkisi yok' using errcode = '42501';
  end if;
  delete from public.denetimler where id = p_id and denetim_durumu <> 'Çalışma Tamamlandı' and ilk_tamamlanma_at is null;
  if not found then raise exception 'Silinecek devam eden denetim bulunamadı' using errcode = 'P0002'; end if;
end $$;

revoke all on function public.aves_devam_eden_denetimler() from public, anon;
revoke all on function public.aves_denetim_sil(uuid) from public, anon;
grant execute on function public.aves_devam_eden_denetimler(), public.aves_denetim_sil(uuid) to authenticated;
grant execute on function public.aves_yoneticiye_kapali(text, text, timestamptz, text), public.aves_denetim_icerigi_acik(uuid),
  public.aves_uuid_veya_null(text), public.aves_dolu_alan_sayisi(jsonb) to authenticated;

commit;
