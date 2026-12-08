-- DB senaryo testi — migration 89 (yönetici görünürlüğü, 24 saat, takip onayı, devam eden listesi/silme)
-- Personalar: A mühendis (sahip), B yönetici, T teknik müdür, C atanan, D ilgisiz. ROLLBACK ile biter.
begin;

-- Test şemasında olmayan, canlıdaki "saha guncelleme" kuralının karşılığı (rollback ile gider).
alter table public.saha_kontrol drop constraint saha_kontrol_denetim_id_fkey,
  add constraint saha_kontrol_denetim_id_fkey foreign key (denetim_id) references public.denetimler(id) on delete cascade;
-- Canlıdaki kimlik tetikleyicisi: INSERT'te (upsert dahil) sahibi oturumdaki kişi yapar.
create or replace function pg_temp.kimlik() returns trigger language plpgsql as $f$
begin
  if current_user = 'authenticated' and tg_op = 'INSERT' then new.olusturan_email := public.aves_oturum_emaili(); end if;
  return new;
end $f$;
create trigger trg_aves_denetim_kimligi_t89 before insert on public.denetimler for each row execute function pg_temp.kimlik();
create trigger trg_aves_saha_kimligi_t89 before insert on public.saha_kontrol for each row execute function pg_temp.kimlik();
create policy "t89 saha ekleme" on public.saha_kontrol for insert to authenticated
with check (exists (select 1 from public.denetimler d where d.id = saha_kontrol.denetim_id and lower(d.olusturan_email) = public.aves_oturum_emaili()));
create policy "t89 atanan guncelleme" on public.denetimler for update to authenticated
using (lower(takip_atanan_email) = public.aves_oturum_emaili());
create policy "t89 denetim ekleme" on public.denetimler for insert to authenticated
with check (public.aves_aktif_kullanici_mi() and lower(olusturan_email) = public.aves_oturum_emaili());
create policy "t89 saha guncelleme" on public.saha_kontrol for update to authenticated
using (exists (select 1 from public.denetimler d where d.id = saha_kontrol.denetim_id and d.denetim_durumu in ('Devam Ediyor','Gözden Geçirme') and public.aves_denetim_yazabilir_mi(d.olusturan_email)));

insert into public.kullanici_profilleri (email, ad_soyad, rol, aktif) values
  ('a89@test.local', 'A', 'muhendis', true), ('b89@test.local', 'B', 'yonetici', true),
  ('t89@test.local', 'T', 'teknik_mudur', true), ('c89@test.local', 'C', 'muhendis', true),
  ('d89@test.local', 'D', 'muhendis', true)
on conflict (email) do update set aktif = excluded.aktif, rol = excluded.rol;

insert into public.denetimler (id, musteri_unvani, asansor_seri_no, olusturan_email, ana_standart, denetim_durumu, kontrol_profili, denetim_form_kayitlari) values
  ('89000000-0000-4000-8000-000000000001', 'Devam Eden', 'S1', 'a89@test.local', 'EN 81-20', 'Devam Ediyor', 'modul_g_tam', '{"forms":{"x":{"y":"12","z":""}}}'),
  ('89000000-0000-4000-8000-000000000002', 'Biten', 'S2', 'a89@test.local', 'EN 81-20', 'Çalışma Tamamlandı', 'modul_g_tam', null),
  ('89000000-0000-4000-8000-000000000003', 'Eski Biten', 'S3', 'a89@test.local', 'EN 81-20', 'Çalışma Tamamlandı', 'modul_g_tam', null);
update public.denetimler set ilk_tamamlanma_at = now() where false;
insert into public.saha_kontrol (id, denetim_id, madde_id, sira_no, bolum, standart_grubu, kontrol_basligi, durum) values
  ('89100000-0000-4000-8000-000000000001', '89000000-0000-4000-8000-000000000001', 'M1', 1, 'A', 'G', 'k', 'Uygulanmaz'),
  ('89100000-0000-4000-8000-000000000003', '89000000-0000-4000-8000-000000000003', 'M1', 1, 'A', 'G', 'k', null);

-- 3 numaralı kaydın süresi dolmuş olsun (bakım rolü tetikleyici dışında doğrudan yazar).
alter table public.denetimler disable trigger trg_zz_aves_duzenleme_suresi;
update public.denetimler set ilk_tamamlanma_at = now() - interval '25 hours' where id = '89000000-0000-4000-8000-000000000003';
alter table public.denetimler enable trigger trg_zz_aves_duzenleme_suresi;

create or replace function pg_temp.kim(p text) returns void language plpgsql as $f$
begin perform set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'email', p)::text, true); end $f$;
grant execute on function pg_temp.kim(text) to authenticated;

do $$
declare v_n int; v_m int; v_hata boolean; v_cevap int; v_id uuid;
begin
  set local role authenticated;

  -- 1. Yönetici ve teknik müdür devam eden kaydın satırını ve maddelerini göremez; biteni görür.
  perform pg_temp.kim('b89@test.local');
  select count(*) into v_n from public.denetimler where id = '89000000-0000-4000-8000-000000000001';
  select count(*) into v_m from public.saha_kontrol where denetim_id = '89000000-0000-4000-8000-000000000001';
  if v_n <> 0 or v_m <> 0 then raise exception 'FAIL 1: yönetici devam edeni görüyor (% / %)', v_n, v_m; end if;
  select count(*) into v_n from public.denetimler where id = '89000000-0000-4000-8000-000000000002';
  if v_n <> 1 then raise exception 'FAIL 1: yönetici biteni görmeli'; end if;
  perform pg_temp.kim('t89@test.local');
  select count(*) into v_n from public.denetimler where id = '89000000-0000-4000-8000-000000000001';
  if v_n <> 0 then raise exception 'FAIL 1: teknik müdür devam edeni görüyor'; end if;
  perform pg_temp.kim('a89@test.local');
  select count(*) into v_n from public.saha_kontrol where denetim_id = '89000000-0000-4000-8000-000000000001';
  if v_n <> 1 then raise exception 'FAIL 1: sahibi kendi maddesini görmeli'; end if;
  perform pg_temp.kim('d89@test.local');
  select count(*) into v_n from public.denetimler where olusturan_email = 'a89@test.local';
  if v_n <> 0 then raise exception 'FAIL 1: ilgisiz mühendis görüyor'; end if;
  raise notice 'PASS 1: görünürlük';

  -- 2. Liste bilgisi: yönetici sayıları görür; mühendis bu işlevden hiçbir şey alamaz.
  perform pg_temp.kim('b89@test.local');
  select cevap_sayisi into v_cevap from public.aves_devam_eden_denetimler() where id = '89000000-0000-4000-8000-000000000001';
  if v_cevap is distinct from 2 then raise exception 'FAIL 2: cevap sayısı % (beklenen 2)', v_cevap; end if;
  perform pg_temp.kim('d89@test.local');
  select count(*) into v_n from public.aves_devam_eden_denetimler();
  if v_n <> 0 then raise exception 'FAIL 2: mühendis devam eden listesini alıyor'; end if;
  raise notice 'PASS 2: devam eden listesi';

  -- 3. 24 saat içinde sahibi açıp yazabilir; ilk tamamlanma zamanı istemciden değiştirilemez.
  perform pg_temp.kim('a89@test.local');
  update public.denetimler set denetim_durumu = 'Gözden Geçirme', ilk_tamamlanma_at = now() + interval '9 days' where id = '89000000-0000-4000-8000-000000000002';
  select count(*) into v_n from public.denetimler where id = '89000000-0000-4000-8000-000000000002' and denetim_durumu = 'Gözden Geçirme' and ilk_tamamlanma_at <= now();
  if v_n <> 1 then raise exception 'FAIL 3: süre içinde açılamadı ya da zaman değiştirildi'; end if;
  perform pg_temp.kim('b89@test.local');
  select count(*) into v_n from public.denetimler where id = '89000000-0000-4000-8000-000000000002';
  if v_n <> 1 then raise exception 'FAIL 3: düzeltmedeki kayıt yöneticiye görünmeli'; end if;
  raise notice 'PASS 3: süre içinde düzeltme';

  -- 4. Süre dolunca sahibi açamaz ve yazamaz (23514); yönetici açabilir.
  perform pg_temp.kim('a89@test.local');
  v_hata := false;
  begin update public.denetimler set denetim_durumu = 'Gözden Geçirme' where id = '89000000-0000-4000-8000-000000000003';
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 4: süresi dolan kayıt sahibi tarafından açıldı'; end if;
  perform pg_temp.kim('b89@test.local');
  update public.denetimler set denetim_durumu = 'Gözden Geçirme' where id = '89000000-0000-4000-8000-000000000003';
  perform pg_temp.kim('a89@test.local');
  v_hata := false;
  begin update public.saha_kontrol set durum = 'Olumsuz bulgu' where id = '89100000-0000-4000-8000-000000000003';
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 4: süre dolduktan sonra madde yazıldı'; end if;
  raise notice 'PASS 4: süre dolunca kapalı';

  -- 5. Takip: onaysız oluşturulamaz; onaydan sonra oluşur, atanan yazılır, onay tüketilir.
  perform pg_temp.kim('a89@test.local');
  update public.denetimler set denetim_durumu = 'Çalışma Tamamlandı' where id = '89000000-0000-4000-8000-000000000002';
  v_hata := false;
  begin
    insert into public.denetimler (id, musteri_unvani, asansor_seri_no, olusturan_email, ana_standart, takip_onceki_denetim_id)
    values ('89000000-0000-4000-8000-000000000009', 'Takip', 'S2', 'a89@test.local', 'EN 81-20', '89000000-0000-4000-8000-000000000002');
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 5: onaysız takip oluştu'; end if;
  insert into public.takip_talepleri (kaynak_denetim_id, isteyen_email) values ('89000000-0000-4000-8000-000000000002', 'a89@test.local') returning id into v_id;
  update public.takip_talepleri set durum = 'onaylandi' where id = v_id;
  select count(*) into v_n from public.takip_talepleri where id = v_id and durum = 'bekliyor';
  if v_n <> 1 then raise exception 'FAIL 5: mühendis kendi talebini onayladı'; end if;
  perform pg_temp.kim('b89@test.local');
  update public.takip_talepleri set durum = 'onaylandi', atanan_email = 'c89@test.local', atanan_ad = 'C' where id = v_id;
  perform pg_temp.kim('a89@test.local');
  insert into public.denetimler (id, musteri_unvani, asansor_seri_no, olusturan_email, ana_standart, takip_onceki_denetim_id)
  values ('89000000-0000-4000-8000-000000000009', 'Takip', 'S2', 'a89@test.local', 'EN 81-20', '89000000-0000-4000-8000-000000000002');
  select count(*) into v_n from public.denetimler where id = '89000000-0000-4000-8000-000000000009' and takip_atanan_email = 'c89@test.local';
  if v_n <> 1 then raise exception 'FAIL 5: atanan yazılmadı'; end if;
  select count(*) into v_n from public.takip_talepleri where id = v_id and durum = 'kullanildi';
  if v_n <> 1 then raise exception 'FAIL 5: onay tüketilmedi'; end if;
  raise notice 'PASS 5: takip onayı';

  -- 5b. Takip başkasına atanmışsa ilk denetçi cevap yazamaz; ilk gönderimin aynen tekrarı serbesttir.
  reset role;
  insert into public.saha_kontrol (id, denetim_id, madde_id, sira_no, bolum, standart_grubu, kontrol_basligi, durum)
  values ('89100000-0000-4000-8000-000000000009', '89000000-0000-4000-8000-000000000009', 'M1', 1, 'A', 'G', 'k', null);
  set local role authenticated;
  perform pg_temp.kim('a89@test.local');
  update public.saha_kontrol set durum = null where id = '89100000-0000-4000-8000-000000000009';
  v_hata := false;
  begin update public.saha_kontrol set durum = 'Uygulanmaz' where id = '89100000-0000-4000-8000-000000000009';
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 5b: atanmamış ilk denetçi cevap yazdı'; end if;
  raise notice 'PASS 5b: takipte yalnız atanan yazar';

  -- 5d. Atanan mühendisin gerçek gönderimi "ekle ya da güncelle"dir; kabul edilir ve sahiplik değişmez.
  perform pg_temp.kim('c89@test.local');
  insert into public.saha_kontrol (id, denetim_id, madde_id, sira_no, bolum, standart_grubu, kontrol_basligi, durum, olusturan_email)
  values ('89100000-0000-4000-8000-000000000009', '89000000-0000-4000-8000-000000000009', 'M1', 1, 'A', 'G', 'k', 'Uygulanmaz', 'a89@test.local')
  on conflict (id) do update set durum = excluded.durum, olusturan_email = excluded.olusturan_email;
  insert into public.denetimler (id, musteri_unvani, asansor_seri_no, olusturan_email, ana_standart, takip_onceki_denetim_id, takip_atanan_email, denetim_durumu)
  values ('89000000-0000-4000-8000-000000000009', 'Takip', 'S2', 'a89@test.local', 'EN 81-20', '89000000-0000-4000-8000-000000000002', 'c89@test.local', 'Gözden Geçirme')
  on conflict (id) do update set denetim_durumu = excluded.denetim_durumu, olusturan_email = excluded.olusturan_email;
  select count(*) into v_n from public.denetimler where id = '89000000-0000-4000-8000-000000000009' and olusturan_email = 'a89@test.local' and denetim_durumu = 'Gözden Geçirme';
  select count(*) into v_m from public.saha_kontrol where id = '89100000-0000-4000-8000-000000000009' and olusturan_email is distinct from 'c89@test.local' and durum = 'Uygulanmaz';
  if v_n <> 1 or v_m <> 1 then raise exception 'FAIL 5d: atanan gönderemedi ya da sahiplik değişti (% / %)', v_n, v_m; end if;
  v_hata := false;
  begin insert into public.saha_kontrol (id, denetim_id, madde_id, sira_no, bolum, standart_grubu, kontrol_basligi)
    values (gen_random_uuid(), '89000000-0000-4000-8000-000000000009', 'M2', 2, 'A', 'G', 'k');
  exception when insufficient_privilege then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 5d: atanan listede olmayan yeni madde ekledi'; end if;
  raise notice 'PASS 5d: atanan gönderir';

  -- 5c. Atanan mühendis, istemci ilk_tamamlanma_at gönderse de takibi tamamlayabilir; zaman sunucudan gelir.
  perform pg_temp.kim('c89@test.local');
  update public.denetimler set denetim_durumu = 'Çalışma Tamamlandı', ilk_tamamlanma_at = now() + interval '3 days'
  where id = '89000000-0000-4000-8000-000000000009';
  select count(*) into v_n from public.denetimler where id = '89000000-0000-4000-8000-000000000009' and ilk_tamamlanma_at <= now();
  if v_n <> 1 then raise exception 'FAIL 5c: atanan tamamlayamadı'; end if;
  raise notice 'PASS 5c: atanan tamamlar';

  -- 6. Silme: mühendis silemez; yönetici göremediği devam eden kaydı işlevle siler.
  perform pg_temp.kim('a89@test.local');
  v_hata := false;
  begin perform public.aves_denetim_sil('89000000-0000-4000-8000-000000000001');
  exception when insufficient_privilege then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 6: mühendis sildi'; end if;
  perform pg_temp.kim('b89@test.local');
  v_hata := false;
  begin perform public.aves_denetim_sil('89000000-0000-4000-8000-000000000003');
  exception when no_data_found then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 6: bir kez tamamlanmış kayıt devam eden diye silindi'; end if;
  perform public.aves_denetim_sil('89000000-0000-4000-8000-000000000001');
  perform pg_temp.kim('a89@test.local');
  v_hata := false;
  begin insert into public.denetimler (id, musteri_unvani, asansor_seri_no, olusturan_email, ana_standart)
    values ('89000000-0000-4000-8000-000000000001', 'Geri', 'S1', 'a89@test.local', 'EN 81-20');
  exception when check_violation then v_hata := true; end;
  if not v_hata then raise exception 'FAIL 6: silinen denetim mühendis gönderimiyle geri geldi'; end if;
  perform pg_temp.kim('b89@test.local');
  reset role;
  select count(*) into v_n from public.denetimler where id = '89000000-0000-4000-8000-000000000001';
  if v_n <> 0 then raise exception 'FAIL 6: silinmedi'; end if;
  raise notice 'PASS 6: silme';
end $$;

rollback;
