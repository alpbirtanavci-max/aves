-- AVES R15D rc3.22.0 — bir hesap aynı anda tek cihazdan yazar.
-- Giriş yapan cihaz aktif olur; diğerlerinin yazma istekleri reddedilir (veri o cihazda kalır).
-- Depo (storage) yüklemeleri burada denetlenmez; istemci pasif cihazda yüklemeyi durdurur.
-- Geri alma: trg_00_aves_aktif_cihaz tetikleyicilerini drop etmek yeterlidir.
begin;

create table if not exists public.aktif_cihaz (
  email text primary key,
  cihaz_id text not null,
  aktif_at timestamptz not null default now()
);
alter table public.aktif_cihaz enable row level security;
revoke all on public.aktif_cihaz from anon, authenticated;
grant select on public.aktif_cihaz to authenticated;
drop policy if exists "kendi cihaz kaydi" on public.aktif_cihaz;
create policy "kendi cihaz kaydi" on public.aktif_cihaz for select to authenticated
using (email = public.aves_oturum_emaili());

create or replace function public.aves_cihazi_aktiflestir(p_cihaz text)
returns void language plpgsql security definer set search_path = public, auth, pg_temp set row_security = off as $$
begin
  if not public.aves_aktif_kullanici_mi() then raise exception 'Yetkisiz' using errcode = '42501'; end if;
  if coalesce(p_cihaz, '') = '' or length(p_cihaz) > 100 then raise exception 'Cihaz kimliği geçersiz' using errcode = '22023'; end if;
  insert into public.aktif_cihaz (email, cihaz_id, aktif_at) values (public.aves_oturum_emaili(), p_cihaz, now())
  on conflict (email) do update set cihaz_id = excluded.cihaz_id, aktif_at = excluded.aktif_at;
end $$;
revoke all on function public.aves_cihazi_aktiflestir(text) from public, anon;
grant execute on function public.aves_cihazi_aktiflestir(text) to authenticated;

create or replace function public.aves_aktif_cihaz_siniri()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare v_aktif text;
begin
  if current_user = 'authenticated' then
    select c.cihaz_id into v_aktif from public.aktif_cihaz c where c.email = public.aves_oturum_emaili();
    if v_aktif is not null
       and v_aktif is distinct from (nullif(current_setting('request.headers', true), '')::json ->> 'x-aves-cihaz') then
      raise exception 'AVES_ESKI_CIHAZ: hesap başka bir cihazda açık' using errcode = '42501';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['denetimler', 'saha_kontrol', 'denetim_degisim_gecmisi', 'denetim_fotograflari', 'denetim_teknik_pdf'] loop
    execute format('drop trigger if exists trg_00_aves_aktif_cihaz on public.%I', t);
    execute format('create trigger trg_00_aves_aktif_cihaz before insert or update or delete on public.%I for each row execute function public.aves_aktif_cihaz_siniri()', t);
  end loop;
end $$;

commit;
