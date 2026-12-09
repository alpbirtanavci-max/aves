-- DB senaryo testi — migration 90 (tek cihaz). ROLLBACK ile biter.
begin;

insert into public.kullanici_profilleri (email, ad_soyad, rol, aktif) values
  ('a90@test.local', 'A', 'muhendis', true), ('d90@test.local', 'D', 'muhendis', true)
on conflict (email) do update set aktif = excluded.aktif, rol = excluded.rol;
insert into public.denetimler (id, musteri_unvani, asansor_seri_no, olusturan_email, ana_standart, denetim_durumu) values
  ('90000000-0000-4000-8000-000000000001', 'M', 'S1', 'a90@test.local', 'EN 81-20', 'Devam Ediyor');
create policy "t90 denetim guncelleme" on public.denetimler for update to authenticated
using (lower(olusturan_email) = public.aves_oturum_emaili());

create or replace function pg_temp.kim(p text, c text) returns void language plpgsql as $f$
begin
  perform set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'email', p)::text, true);
  perform set_config('request.headers', case when c is null then '{}' else json_build_object('x-aves-cihaz', c)::text end, true);
end $f$;
create or replace function pg_temp.yaz() returns boolean language plpgsql as $f$
begin
  update public.denetimler set musteri_unvani = musteri_unvani || '.' where id = '90000000-0000-4000-8000-000000000001';
  return true;
exception when insufficient_privilege then
  if sqlerrm not like 'AVES_ESKI_CIHAZ%' then raise; end if;
  return false;
end $f$;
grant execute on function pg_temp.kim(text, text), pg_temp.yaz() to authenticated;

do $$
declare v_n int;
begin
  set local role authenticated;
  perform pg_temp.kim('a90@test.local', null);
  if not pg_temp.yaz() then raise exception 'FAIL 1: kayıtlı cihaz yokken yazılamadı'; end if;
  raise notice 'PASS 1';

  perform pg_temp.kim('a90@test.local', 'cihaz-1');
  perform public.aves_cihazi_aktiflestir('cihaz-1');
  if not pg_temp.yaz() then raise exception 'FAIL 2: aktif cihaz yazamadı'; end if;
  perform pg_temp.kim('a90@test.local', 'cihaz-2');
  if pg_temp.yaz() then raise exception 'FAIL 2: ikinci cihaz yazdı'; end if;
  perform pg_temp.kim('a90@test.local', null);
  if pg_temp.yaz() then raise exception 'FAIL 2: cihaz bildirmeyen eski sürüm yazdı'; end if;
  raise notice 'PASS 2';

  perform pg_temp.kim('a90@test.local', 'cihaz-2');
  perform public.aves_cihazi_aktiflestir('cihaz-2');
  if not pg_temp.yaz() then raise exception 'FAIL 3: devralan cihaz yazamadı'; end if;
  perform pg_temp.kim('a90@test.local', 'cihaz-1');
  if pg_temp.yaz() then raise exception 'FAIL 3: eski cihaz yazdı'; end if;
  raise notice 'PASS 3';

  perform pg_temp.kim('d90@test.local', 'cihaz-9');
  select count(*) into v_n from public.aktif_cihaz;
  if v_n <> 0 then raise exception 'FAIL 4: başkasının cihaz kaydı görünüyor'; end if;
  raise notice 'PASS 4';
  reset role;
end $$;

rollback;
