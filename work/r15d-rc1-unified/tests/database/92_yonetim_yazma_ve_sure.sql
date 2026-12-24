-- DB senaryo testi — migration 92 (yazma yetkilisinin var olan kaydı göndermesi, 24 saat başlangıcı, anon kapatma).
-- Hazırlayan: Alpbirtan Avcı. Personalar: A mühendis (sahip), T teknik müdür (B yönetim), C atanan ikinci mühendis, D ilgisiz. ROLLBACK ile biter.
begin;

create or replace function pg_temp.kimlik() returns trigger language plpgsql as $f$
begin
  if public.aves_oturum_emaili() = '' then return new; end if;
  if tg_op = 'INSERT' then new.olusturan_email := public.aves_oturum_emaili(); end if;
  return new;
end $f$;
create trigger trg_aves_denetim_kimligi_t92 before insert or update on public.denetimler for each row execute function pg_temp.kimlik();
-- (C, takip ataması yapılmadan sınanır: aves92 işlevleri atamaya bakmaz.)
-- Canlıdaki "saha guncelleme" politikasının karşılığı.
create policy "t92 saha guncelleme" on public.saha_kontrol for update to authenticated
using (exists (select 1 from public.denetimler d where d.id = saha_kontrol.denetim_id and public.aves_denetim_yazabilir_mi(d.olusturan_email)));

insert into public.kullanici_profilleri (email, ad_soyad, rol, aktif) values
  ('a92@test.local', 'A', 'muhendis', true), ('t92@test.local', 'T', 'teknik_mudur', true), ('d92@test.local', 'D', 'muhendis', true), ('c92@test.local', 'C', 'muhendis', true)
on conflict (email) do update set aktif = excluded.aktif, rol = excluded.rol;

insert into public.denetimler (id, musteri_unvani, asansor_seri_no, olusturan_email, ana_standart, denetim_durumu) values
  ('92000000-0000-4000-8000-000000000001', 'Yeniden Açılan', 'S1', 'a92@test.local', 'EN 81-20', 'Çalışma Tamamlandı'),
  ('92000000-0000-4000-8000-000000000002', 'Hiç Bitmemiş', 'S2', 'a92@test.local', 'EN 81-20', 'Devam Ediyor'),
  ('92000000-0000-4000-8000-000000000003', 'Geç Gönderilen', 'S3', 'a92@test.local', 'EN 81-20', 'Devam Ediyor');
update public.denetimler set denetim_durumu = 'Gözden Geçirme' where id = '92000000-0000-4000-8000-000000000001';
insert into public.saha_kontrol (id, denetim_id, madde_id, sira_no, bolum, standart_grubu, kontrol_basligi) values
  ('92100000-0000-4000-8000-000000000001', '92000000-0000-4000-8000-000000000001', 'M1', 1, 'A', 'G', 'k'),
  ('92100000-0000-4000-8000-000000000002', '92000000-0000-4000-8000-000000000002', 'M1', 1, 'A', 'G', 'k');

create or replace function pg_temp.kim(p text) returns void language plpgsql as $f$
begin perform set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'email', p)::text, true); end $f$;
grant execute on function pg_temp.kim(text) to authenticated;

do $$
declare v_hata boolean; v_durum text; v_ilk timestamptz;
begin
  set local role authenticated;

  -- 1. Teknik müdür, görebildiği başkasının kaydındaki var olan maddeyi "ekle ya da güncelle" ile gönderir.
  perform pg_temp.kim('t92@test.local');
  insert into public.saha_kontrol (id, denetim_id, madde_id, sira_no, bolum, standart_grubu, kontrol_basligi, durum)
  values ('92100000-0000-4000-8000-000000000001', '92000000-0000-4000-8000-000000000001', 'M1', 1, 'A', 'G', 'k', 'Uygulanmaz')
  on conflict (id) do update set durum = excluded.durum;
  select durum into v_durum from public.saha_kontrol where id = '92100000-0000-4000-8000-000000000001';
  if v_durum is distinct from 'Uygulanmaz' then raise exception 'FAIL 1: teknik müdür maddeyi gönderemedi'; end if;
  insert into public.denetimler (id, musteri_unvani, asansor_seri_no, olusturan_email, ana_standart, denetim_durumu)
  values ('92000000-0000-4000-8000-000000000001', 'Düzeltildi', 'S1', 'a92@test.local', 'EN 81-20', 'Gözden Geçirme')
  on conflict (id) do update set musteri_unvani = excluded.musteri_unvani;
  raise notice 'PASS 1: yazma yetkilisi var olan kaydı gönderir';

  -- 2. Yeni madde açamaz; bitmemiş denetimin içeriğine yazamaz; ilgisiz mühendis hiç yazamaz.
  v_hata := false;
  begin insert into public.saha_kontrol (id, denetim_id, madde_id, sira_no, bolum, standart_grubu, kontrol_basligi)
        values (gen_random_uuid(), '92000000-0000-4000-8000-000000000001', 'M9', 9, 'A', 'G', 'k');
  exception when insufficient_privilege then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 2: teknik müdür yeni madde açtı'; end if;
  v_hata := false;
  begin insert into public.saha_kontrol (id, denetim_id, madde_id, sira_no, bolum, standart_grubu, kontrol_basligi, durum)
        values ('92100000-0000-4000-8000-000000000002', '92000000-0000-4000-8000-000000000002', 'M1', 1, 'A', 'G', 'k', 'Uygulanmaz')
        on conflict (id) do update set durum = excluded.durum;
  exception when insufficient_privilege then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 2: bitmemiş denetime yazıldı'; end if;
  perform pg_temp.kim('d92@test.local');
  v_hata := false;
  begin insert into public.saha_kontrol (id, denetim_id, madde_id, sira_no, bolum, standart_grubu, kontrol_basligi, durum)
        values ('92100000-0000-4000-8000-000000000001', '92000000-0000-4000-8000-000000000001', 'M1', 1, 'A', 'G', 'k', 'Olumsuz bulgu')
        on conflict (id) do update set durum = excluded.durum;
  exception when insufficient_privilege then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 2: ilgisiz mühendis yazdı'; end if;
  -- C: takibe atanmış mühendis. Bu migration ona yeni bir yazma yolu açmaz.
  perform pg_temp.kim('c92@test.local');
  if public.aves_yazilabilir_madde_mi('92100000-0000-4000-8000-000000000001', '92000000-0000-4000-8000-000000000001')
     or public.aves_yazilabilir_denetim_mi('92000000-0000-4000-8000-000000000001') then
    raise exception 'FAIL 2: atanan ikinci mühendis aves92 ile yazma yetkisi aldı';
  end if;
  raise notice 'PASS 2: yetki sınırı';

  -- 3. 24 saat, tuşa basıldığı andan başlar.
  perform pg_temp.kim('a92@test.local');
  update public.denetimler set denetim_durumu = 'Çalışma Tamamlandı', calisma_tamamlandi_at = now() - interval '25 hours'
   where id = '92000000-0000-4000-8000-000000000003';
  select ilk_tamamlanma_at into v_ilk from public.denetimler where id = '92000000-0000-4000-8000-000000000003';
  if v_ilk > now() - interval '24 hours' then raise exception 'FAIL 3: süre eşitleme anından başlatıldı (%)', v_ilk; end if;
  v_hata := false;
  begin update public.denetimler set musteri_unvani = 'Geç' where id = '92000000-0000-4000-8000-000000000003';
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 3: süre dolduğu halde değişti'; end if;
  raise notice 'PASS 3: süre tamamlama anından';

  reset role;
  if has_function_privilege('anon', 'public.aves_silinmis_mi(uuid)', 'execute')
     or has_function_privilege('anon', 'public.aves_yazilabilir_madde_mi(uuid,uuid)', 'execute') then
    raise exception 'FAIL 4: oturumsuz istemci yetki işlevi çağırabiliyor';
  end if;
  raise notice 'PASS 4: anon kapalı';
end $$;

rollback;
