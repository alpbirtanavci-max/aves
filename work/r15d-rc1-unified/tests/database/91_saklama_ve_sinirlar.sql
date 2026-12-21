-- DB senaryo testi — migration 91 (24 saat kuralının kapanış açığı, takipte ilk denetçi sınırı,
-- silinen denetimin 30 gün saklanması). Personalar: A mühendis (sahip), B yönetici, C atanan, D ilgisiz. ROLLBACK ile biter.
begin;

alter table public.saha_kontrol drop constraint saha_kontrol_denetim_id_fkey,
  add constraint saha_kontrol_denetim_id_fkey foreign key (denetim_id) references public.denetimler(id) on delete cascade;
alter table public.denetim_fotograflari drop constraint denetim_fotograflari_denetim_id_fkey,
  add constraint denetim_fotograflari_denetim_id_fkey foreign key (denetim_id) references public.denetimler(id) on delete cascade;
alter table public.saha_kontrol add column if not exists olusturan_ad text, add column if not exists son_degistiren_email text;
-- Canlıdaki kimlik tetikleyicisinin (migration 28) karşılığı: ekleyen sahip olur, her yazımda son değiştiren güncellenir.
create or replace function pg_temp.kimlik() returns trigger language plpgsql as $f$
begin
  if public.aves_oturum_emaili() = '' then return new; end if;
  if tg_op = 'INSERT' then new.olusturan_email := public.aves_oturum_emaili(); new.olusturan_ad := 'oturum'; end if;
  new.son_degistiren_email := public.aves_oturum_emaili();
  return new;
end $f$;
create trigger trg_aves_denetim_kimligi_t91 before insert or update on public.denetimler for each row execute function pg_temp.kimlik();
create trigger trg_aves_saha_kimligi_t91 before insert or update on public.saha_kontrol for each row execute function pg_temp.kimlik();
create policy "t91 atanan guncelleme" on public.denetimler for update to authenticated using (lower(takip_atanan_email) = public.aves_oturum_emaili());
create policy "t91 foto" on public.denetim_fotograflari for all to authenticated using (true) with check (true);

insert into public.kullanici_profilleri (email, ad_soyad, rol, aktif) values
  ('a91@test.local', 'A', 'muhendis', true), ('b91@test.local', 'B', 'yonetici', true),
  ('c91@test.local', 'C', 'muhendis', true), ('d91@test.local', 'D', 'muhendis', true)
on conflict (email) do update set aktif = excluded.aktif, rol = excluded.rol;

insert into public.denetimler (id, musteri_unvani, asansor_seri_no, olusturan_email, ana_standart, denetim_durumu, takip_atanan_email) values
  ('91000000-0000-4000-8000-000000000001', 'Yeniden Açılan', 'S1', 'a91@test.local', 'EN 81-20', 'Gözden Geçirme', null),
  ('91000000-0000-4000-8000-000000000002', 'Süresi Dolan', 'S2', 'a91@test.local', 'EN 81-20', 'Çalışma Tamamlandı', null),
  ('91000000-0000-4000-8000-000000000003', 'Yeni Biten', 'S3', 'a91@test.local', 'EN 81-20', 'Çalışma Tamamlandı', null),
  ('91000000-0000-4000-8000-000000000004', 'Takip', 'S4', 'a91@test.local', 'EN 81-20', 'Devam Ediyor', 'c91@test.local'),
  ('91000000-0000-4000-8000-000000000005', 'Silinecek', 'S5', 'a91@test.local', 'EN 81-20', 'Devam Ediyor', null),
  ('91000000-0000-4000-8000-000000000006', 'Sonra Silinecek', 'S6', 'a91@test.local', 'EN 81-20', 'Devam Ediyor', null);
insert into public.saha_kontrol (id, denetim_id, madde_id, sira_no, bolum, standart_grubu, kontrol_basligi, durum, olusturan_email) values
  ('91100000-0000-4000-8000-000000000005', '91000000-0000-4000-8000-000000000005', 'M1', 1, 'A', 'G', 'k', 'Uygulanmaz', 'a91@test.local');
insert into public.denetim_fotograflari (id, denetim_id, object_path) values
  ('91200000-0000-4000-8000-000000000004', '91000000-0000-4000-8000-000000000004', '91000000-0000-4000-8000-000000000004/a.jpg'),
  ('91200000-0000-4000-8000-000000000005', '91000000-0000-4000-8000-000000000005', '91000000-0000-4000-8000-000000000005/a.jpg');

alter table public.denetimler disable trigger trg_zz_aves_duzenleme_suresi;
update public.denetimler set ilk_tamamlanma_at = now() - interval '25 hours'
 where id in ('91000000-0000-4000-8000-000000000001', '91000000-0000-4000-8000-000000000002');
alter table public.denetimler enable trigger trg_zz_aves_duzenleme_suresi;

create or replace function pg_temp.kim(p text) returns void language plpgsql as $f$
begin perform set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'email', p)::text, true); end $f$;
grant execute on function pg_temp.kim(text) to authenticated;

do $$
declare v_n int; v_hata boolean; v_sahip text;
begin
  set local role authenticated;

  -- 1. Süre dolduktan sonra kapanışla birlikte içerik değiştirilemez; yalın kapanış serbesttir.
  perform pg_temp.kim('a91@test.local');
  v_hata := false;
  begin update public.denetimler set denetim_durumu = 'Çalışma Tamamlandı', denetim_form_kayitlari = '{"forms":{"x":1}}'
        where id = '91000000-0000-4000-8000-000000000001';
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 1: süre dolduktan sonra kapanışla form kaydı değişti'; end if;
  v_hata := false;
  begin update public.denetimler set denetim_durumu = 'Çalışma Tamamlandı', musteri_unvani = 'Başka'
        where id = '91000000-0000-4000-8000-000000000001';
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 1: süre dolduktan sonra kapanışla firma adı değişti'; end if;
  update public.denetimler set denetim_durumu = 'Çalışma Tamamlandı' where id = '91000000-0000-4000-8000-000000000001';
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'FAIL 1: yalın kapanış reddedildi'; end if;
  raise notice 'PASS 1: kapanışta içerik kilidi';

  -- 2. Tamamlanmış kayıtta süre dolunca künye de kapalı; süre içinde ve yönetici için açık.
  v_hata := false;
  begin update public.denetimler set musteri_unvani = 'Başka' where id = '91000000-0000-4000-8000-000000000002';
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 2: süre dolduktan sonra künye değişti'; end if;
  update public.denetimler set musteri_unvani = 'Düzeltilmiş' where id = '91000000-0000-4000-8000-000000000003';
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'FAIL 2: süre içindeki düzeltme reddedildi'; end if;
  perform pg_temp.kim('b91@test.local');
  update public.denetimler set musteri_unvani = 'Yönetici' where id = '91000000-0000-4000-8000-000000000002';
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'FAIL 2: yönetici düzeltemedi'; end if;
  raise notice 'PASS 2: künye kilidi';

  perform pg_temp.kim('a91@test.local');
  v_hata := false;
  begin update public.denetimler set denetimi_yapan = 'Başkası' where id = '91000000-0000-4000-8000-000000000002';
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 2: süre dolduktan sonra denetçi adı değişti'; end if;

  -- 3. Takip başkasındayken ilk denetçi teknik dosya kaydını, fotoğrafı ve PDF'i değiştiremez.
  perform pg_temp.kim('a91@test.local');
  v_hata := false;
  begin update public.denetimler set teknik_dosya_kayitlari = '{"a":1}' where id = '91000000-0000-4000-8000-000000000004';
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 3: ilk denetçi teknik dosya kaydını değiştirdi'; end if;
  v_hata := false;
  begin insert into public.denetim_fotograflari (denetim_id, object_path) values
    ('91000000-0000-4000-8000-000000000004', '91000000-0000-4000-8000-000000000004/b.jpg');
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 3: ilk denetçi fotoğraf ekledi'; end if;
  v_hata := false;
  begin delete from public.denetim_fotograflari where id = '91200000-0000-4000-8000-000000000004';
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 3: ilk denetçi fotoğraf sildi'; end if;
  v_hata := false;
  begin insert into public.denetim_teknik_pdf (denetim_id, file_name, object_path, file_size_bytes, sha256) values
    ('91000000-0000-4000-8000-000000000004', 'x.pdf', '91000000-0000-4000-8000-000000000004/91300000-0000-4000-8000-000000000001.pdf', 10, repeat('a', 64));
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 3: ilk denetçi teknik PDF ekledi'; end if;
  if not public.aves_takip_baskasinda('91000000-0000-4000-8000-000000000004') then raise exception 'FAIL 3: depo kuralı A için kapalı olmalı'; end if;
  perform pg_temp.kim('c91@test.local');
  if public.aves_takip_baskasinda('91000000-0000-4000-8000-000000000004') then raise exception 'FAIL 3: depo kuralı atanana açık olmalı'; end if;
  insert into public.denetim_fotograflari (denetim_id, object_path) values
    ('91000000-0000-4000-8000-000000000004', '91000000-0000-4000-8000-000000000004/c.jpg');
  perform pg_temp.kim('d91@test.local');
  v_hata := false;
  begin insert into public.denetim_fotograflari (denetim_id, object_path) values
    ('91000000-0000-4000-8000-000000000004', '91000000-0000-4000-8000-000000000004/d.jpg');
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 3: ilgisiz mühendis fotoğraf ekledi'; end if;
  reset role;
  if has_function_privilege('anon', 'public.aves_takip_baskasinda(uuid)', 'execute') then raise exception 'FAIL 3: oturumsuz kullanıcı atama sorgulayabiliyor'; end if;
  select count(*) into v_n from pg_policies where schemaname = 'storage' and policyname like 'aves91 takip %';
  if v_n <> 3 then raise exception 'FAIL 3: depo kuralları eksik (%)', v_n; end if;
  set local role authenticated;
  raise notice 'PASS 3: takipte yalnız atanan yazar (fotoğraf, PDF, teknik dosya)';

  -- 4. Silinen denetim 30 gün saklanır; yalnız yönetim görür ve geri yükler.
  perform pg_temp.kim('b91@test.local');
  perform public.aves_denetim_sil('91000000-0000-4000-8000-000000000005');
  select count(*) into v_n from public.aves_silinen_denetim_listesi() where id = '91000000-0000-4000-8000-000000000005';
  if v_n <> 1 then raise exception 'FAIL 4: silinen kayıt listede yok'; end if;
  perform pg_temp.kim('a91@test.local');
  select count(*) into v_n from public.aves_silinen_denetim_listesi();
  if v_n <> 0 then raise exception 'FAIL 4: mühendis silinen listesini alıyor'; end if;
  v_hata := false;
  begin perform 1 from public.silinen_denetim_arsivi;
  exception when insufficient_privilege then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 4: arşiv tablosu doğrudan okunabiliyor'; end if;
  v_hata := false;
  begin perform public.aves_silinen_geri_yukle('91000000-0000-4000-8000-000000000005');
  exception when insufficient_privilege then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 4: mühendis geri yükledi'; end if;
  perform pg_temp.kim('b91@test.local');
  perform public.aves_silinen_geri_yukle('91000000-0000-4000-8000-000000000005');
  perform pg_temp.kim('d91@test.local');
  select count(*) into v_n from public.aves_silinen_denetim_listesi();
  if v_n <> 0 then raise exception 'FAIL 4: ilgisiz mühendis silinen listesini alıyor'; end if;
  v_hata := false;
  begin perform public.aves_silinen_geri_yukle('91000000-0000-4000-8000-000000000005');
  exception when insufficient_privilege then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 4: ilgisiz mühendis geri yükledi'; end if;
  reset role;
  select count(*) into v_n from public.saha_kontrol where denetim_id = '91000000-0000-4000-8000-000000000005'
    and (son_degistiren_email = 'b91@test.local' or olusturan_ad = 'oturum');
  if v_n <> 0 then raise exception 'FAIL 4: geri yükleme maddeyi yöneticiye mal etti'; end if;
  select count(*) into v_n from public.denetimler where id = '91000000-0000-4000-8000-000000000005' and son_degistiren_email = 'b91@test.local';
  if v_n <> 0 then raise exception 'FAIL 4: geri yükleme denetimi yöneticiye mal etti'; end if;
  select olusturan_email into v_sahip from public.denetimler where id = '91000000-0000-4000-8000-000000000005';
  if v_sahip is distinct from 'a91@test.local' then raise exception 'FAIL 4: sahip % oldu', v_sahip; end if;
  select count(*) into v_n from public.saha_kontrol where denetim_id = '91000000-0000-4000-8000-000000000005' and durum = 'Uygulanmaz' and olusturan_email = 'a91@test.local';
  if v_n <> 1 then raise exception 'FAIL 4: saha cevabı geri gelmedi'; end if;
  select count(*) into v_n from public.denetim_fotograflari where denetim_id = '91000000-0000-4000-8000-000000000005';
  if v_n <> 1 then raise exception 'FAIL 4: fotoğraf kaydı geri gelmedi'; end if;
  select count(*) into v_n from public.silinen_denetim_arsivi;
  if v_n <> 0 then raise exception 'FAIL 4: geri yüklenen kayıt arşivde kaldı'; end if;
  select count(*) into v_n from public.silinen_denetimler where id = '91000000-0000-4000-8000-000000000005';
  if v_n <> 0 then raise exception 'FAIL 4: geri yüklenen kayıt silinmiş sayılıyor'; end if;
  raise notice 'PASS 4: sakla ve geri yükle';

  -- 4b. Tamamlanmış kayıt geri yüklenince 24 saatlik süre baştan başlamaz.
  delete from public.denetimler where id = '91000000-0000-4000-8000-000000000002';
  set local role authenticated;
  perform pg_temp.kim('b91@test.local');
  perform public.aves_silinen_geri_yukle('91000000-0000-4000-8000-000000000002');
  reset role;
  select count(*) into v_n from public.denetimler where id = '91000000-0000-4000-8000-000000000002' and ilk_tamamlanma_at < now() - interval '24 hours';
  if v_n <> 1 then raise exception 'FAIL 4b: geri yüklenen kaydın süresi yenilendi'; end if;
  raise notice 'PASS 4b: süre korunur';

  -- 4c. Geri yükleme, aynı kaynak için sonradan alınan takip onayını harcamaz; tetikleyiciler açık kalır.
  insert into public.denetimler (id, musteri_unvani, asansor_seri_no, olusturan_email, ana_standart, takip_onceki_denetim_id)
  values ('91000000-0000-4000-8000-000000000007', 'Eski Takip', 'S3', 'a91@test.local', 'EN 81-20', '91000000-0000-4000-8000-000000000003');
  delete from public.denetimler where id = '91000000-0000-4000-8000-000000000007';
  insert into public.takip_talepleri (kaynak_denetim_id, isteyen_email, durum) values ('91000000-0000-4000-8000-000000000003', 'a91@test.local', 'onaylandi');
  set local role authenticated;
  perform pg_temp.kim('b91@test.local');
  perform public.aves_silinen_geri_yukle('91000000-0000-4000-8000-000000000007');
  reset role;
  select count(*) into v_n from public.takip_talepleri where kaynak_denetim_id = '91000000-0000-4000-8000-000000000003' and durum = 'onaylandi';
  if v_n <> 1 then raise exception 'FAIL 4c: geri yükleme yeni takip onayını harcadı'; end if;
  select count(*) into v_n from pg_trigger where not tgisinternal and tgenabled = 'D';
  if v_n <> 0 then raise exception 'FAIL 4c: % tetikleyici kapalı kaldı', v_n; end if;
  raise notice 'PASS 4c: onay korunur';

  -- 5. 30 günü geçen arşiv bir sonraki silmede temizlenir, süresi dolmayan kalır.
  set local role authenticated;
  perform public.aves_denetim_sil('91000000-0000-4000-8000-000000000005');
  reset role;
  update public.silinen_denetim_arsivi set silindi_at = now() - interval '31 days';
  set local role authenticated;
  select count(*) into v_n from public.aves_silinen_denetim_listesi();
  if v_n <> 0 then raise exception 'FAIL 5: süresi geçen kayıt listeleniyor'; end if;
  perform public.aves_denetim_sil('91000000-0000-4000-8000-000000000006');
  reset role;
  select count(*) into v_n from public.silinen_denetim_arsivi;
  if v_n <> 1 then raise exception 'FAIL 5: arşivde % kayıt (beklenen 1)', v_n; end if;
  raise notice 'PASS 5: 30 gün';
end $$;

rollback;
