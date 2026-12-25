// Duman testi için bellek içi sahte Supabase (PostgREST-lite). Gerçek sunucuya hiç bağlanmaz.
// Sunucu tetikleyicisini taklit eder: her INSERT/UPDATE'te updated_at = now().
import { readFileSync } from 'node:fs';

export function createFakeSupabase({ profile, now = () => new Date().toISOString() }) {
  const tables = { denetimler: [], saha_kontrol: [], denetim_fotograflari: [], madde_kutuphanesi: [], denetim_degisim_gecmisi: [], kullanici_profilleri: [profile], kutuphane_bolum_surumleri: [], cihaz_senkron_durumu: [], denetim_teknik_pdf: [], takip_talepleri: [], aktif_cihaz: [] };
  // Özel depolama: yol -> bayt (yalnız teknik PDF kovası gerçekçi; diğer kovalar eskisi gibi 200 döner).
  const storage = new Map();
  // Madde kütüphanesi: repodaki gerçek tohum veri (uygulama >=900 madde ister).
  try {
    const seed = JSON.parse(readFileSync(new URL('../../data/madde_kutuphanesi.json', import.meta.url), 'utf8'));
    tables.madde_kutuphanesi.push(...seed.filter(r => r.aktif));
  } catch { /* kütüphane yoksa G akışı test edilemez */ }
  const log = [];
  const state = { offline: false, failNext: null, serverClock: 0 };

  // ÜRETİM VERİTABANININ GERÇEK CHECK KISITLARI (pg_constraint'ten okundu). Sahte sunucu bunları uygulamazsa
  // sunucuya özgü ret (ör. Makine dairesi boş → 23514) CI'da görünmez; gerçek olayda veri 30 gün cihazda takılı kaldı.
  // Ret biçimi PostgREST ile aynıdır: 400 + {"code":"23514","message":"new row for relation ... violates check constraint ..."}.
  const bosMu = v => v === null || v === undefined;
  const listede = (v, liste) => bosMu(v) || liste.includes(v);
  const nesneMi = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const DENETIM_KISITLARI = [
    ['denetimler_a3_only_module_g_check', r => r.ana_standart !== '81-1/2+A3' || (r.kontrol_profili === 'modul_g_tam' && listede(r.modul, ['Modül G']) && listede(r.denetim_turu, ['Modül G - Birim Doğrulaması']))],
    ['denetimler_bina_asansor_sayisi_check', r => bosMu(r.bina_asansor_sayisi) || r.bina_asansor_sayisi > 0],
    ['denetimler_denetim_durumu_check', r => ['Devam Ediyor', 'Gözden Geçirme', 'Çalışma Tamamlandı'].includes(r.denetim_durumu)],
    ['denetimler_denetim_form_kayitlari_object_check', r => bosMu(r.denetim_form_kayitlari) || nesneMi(r.denetim_form_kayitlari)],
    ['denetimler_denetim_turu_check', r => listede(r.denetim_turu, ['Modül G - Birim Doğrulaması', 'Modül E - Gözetim Saha Teyidi', 'Modül H1 - Gözetim Saha Teyidi', 'Modül B - AB Tip İncelemesi'])],
    ['denetimler_duzeltme_nedeni_check', r => listede(r.duzeltme_nedeni, ['Yanlış seçim düzeltmesi', 'Eksik bilgi tamamlama', 'Saha notu düzeltmesi'])],
    ['denetimler_form_cikti_snapshot_object_chk', r => bosMu(r.form_cikti_snapshot) || nesneMi(r.form_cikti_snapshot)],
    ['denetimler_kabin_giris_duzeni_check', r => listede(r.kabin_giris_duzeni, ['Tek giriş', 'Karşılıklı giriş', 'Bitişik duvarlarda giriş'])],
    ['denetimler_kabin_kapi_acilma_tipi_check', r => listede(r.kabin_kapi_acilma_tipi, ['Teleskopik', 'Merkezi'])],
    ['denetimler_kontrol_profili_check', r => listede(r.kontrol_profili, ['modul_g_tam', 'saha_teyidi_e', 'saha_teyidi_h1', 'modul_b_tip_inceleme'])],
    // NOT VALID: yalnız yeni/güncellenen satırlara uygulanır (eski boş kayıtlar geçerli kalır).
    ['denetimler_makine_dairesi_r15c_check', r => ['MR', 'MRL'].includes(r.makine_dairesi_tipi)],
    ['denetimler_seri_numaralari_object_check', r => bosMu(r.seri_numaralari) || nesneMi(r.seri_numaralari)],
    ['denetimler_teknik_dosya_kayitlari_object_check', r => bosMu(r.teknik_dosya_kayitlari) || nesneMi(r.teknik_dosya_kayitlari)],
  ];
  const MADDE_KISITLARI = [
    ['saha_kontrol_durum_check', r => listede(r.durum, ['Kontrol tamamlandı', 'Olumsuz bulgu', 'Uygulanmaz'])],
    ['saha_kontrol_esik_operator_check', r => listede(r.esik_operator, ['>=', '<='])],
    ['saha_kontrol_gozden_gecirme_nedeni_check', r => listede(r.gozden_gecirme_nedeni, ['Sonra tekrar bakılacak', 'Erişim sağlanacak', 'Ortam / aydınlatma düzeltilecek', 'Teknik bilgi doğrulanacak', 'Diğer'])],
  ];
  const ihlal = (tablo, satir) => {
    const liste = tablo === 'denetimler' ? DENETIM_KISITLARI : tablo === 'saha_kontrol' ? MADDE_KISITLARI : [];
    const hit = liste.find(([, uygun]) => !uygun(satir));
    return hit ? hit[0] : null;
  };
  const kisitHatasi = (tablo, ad) => json(400, { code: '23514', details: null, hint: null, message: `new row for relation "${tablo}" violates check constraint "${ad}"` });
  let tick = 0;
  const stamp = () => { tick += 1; return new Date(Date.parse(now()) + tick).toISOString(); };

  function parseFilters(search) {
    const params = new URLSearchParams(search);
    const filters = [];
    for (const [k, v] of params) {
      if (['select', 'order', 'limit', 'offset'].includes(k)) continue;
      const m = /^(eq|ilike|is|in|neq)\.(.*)$/.exec(v);
      if (m) filters.push({ col: k, op: m[1], val: m[2] });
    }
    return { params, filters };
  }
  const matches = (row, filters) => filters.every(({ col, op, val }) => {
    const cell = row[col];
    if (op === 'eq') return String(cell) === val;
    if (op === 'neq') return String(cell) !== val;
    if (op === 'ilike') return String(cell ?? '').toLowerCase() === val.toLowerCase().replace(/%/g, '');
    if (op === 'is') return val === 'null' ? cell == null : String(cell) === val;
    return true;
  });

  const json = (status, body, extra = {}) => ({ status, contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', ...extra },
    body: JSON.stringify(body) });

  async function handle(route) {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
    const entry = { method, path: url.pathname, query: url.search };
    log.push(entry);
    if (state.offline) return route.abort('internetdisconnected');
    if (state.failNext && state.failNext(entry)) { state.failNext = null; return route.fulfill(json(500, { message: 'enjekte edilen hata' })); }

    // Oturum senaryoları: state.jeton ayarlıysa eski erişim anahtarı 401 alır; state.oturumDustu yenilemeyi de reddeder
    // (Supabase refresh_token_already_used: ikinci bir cihaz eski anahtarı kullandığında tüm oturum iptal edilir).
    if (url.pathname === '/auth/v1/token') {
      if (url.searchParams.get('grant_type') === 'refresh_token') {
        await new Promise(r => setTimeout(r, state.yenilemeGecikmesi || 0));
        if (state.yenilemeHatasi) return route.fulfill(json(state.yenilemeHatasi, { error_code: 'gecici' }));
        if (state.oturumDustu) return route.fulfill(json(400, { error_code: 'refresh_token_already_used', msg: 'Invalid Refresh Token: Already Used' }));
      } else state.oturumDustu = false;
      return route.fulfill(json(200, { access_token: state.jeton || 'fake-access', refresh_token: 'fake-refresh', user: { email: profile.email } }));
    }
    if (state.oturumDustu || (state.jeton && req.headers().authorization !== 'Bearer ' + state.jeton)) return route.fulfill(json(401, { message: 'JWT expired' }));
    const TEKNIK = '/storage/v1/object/denetim-teknik-dosyalari/';
    const TEKNIK_OKU = '/storage/v1/object/authenticated/denetim-teknik-dosyalari/';
    if (method === 'POST' && url.pathname.startsWith(TEKNIK)) {
      storage.set(decodeURIComponent(url.pathname.slice(TEKNIK.length)), req.postDataBuffer());
      return route.fulfill(json(200, { Key: 'denetim-teknik-dosyalari' }));
    }
    if (method === 'GET' && url.pathname.startsWith(TEKNIK_OKU)) {
      const bytes = storage.get(decodeURIComponent(url.pathname.slice(TEKNIK_OKU.length)));
      if (!bytes) return route.fulfill(json(404, { message: 'nesne yok' }));
      return route.fulfill({ status: 200, contentType: 'application/pdf', headers: { 'access-control-allow-origin': '*' }, body: bytes });
    }
    if (method === 'DELETE' && url.pathname === '/storage/v1/object/denetim-teknik-dosyalari') {
      let silinecek = [];
      try { silinecek = JSON.parse(req.postData() || '{}').prefixes || []; } catch { /* boş */ }
      silinecek.forEach(p => storage.delete(p));
      return route.fulfill(json(200, silinecek.map(name => ({ name }))));
    }
    if (url.pathname.startsWith('/storage/')) return route.fulfill(json(200, { Key: 'x' }));
    const rpc = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url.pathname);
    if (rpc) {
      let arg = {};
      try { arg = JSON.parse(req.postData() || '{}'); } catch { /* boş */ }
      const yonetim = ['yonetici', 'teknik_mudur'].includes(profile.rol);
      if (rpc[1] === 'aves_devam_eden_denetimler') {
        return route.fulfill(json(200, !yonetim ? [] : tables.denetimler
          .filter(d => d.olusturan_email !== profile.email && d.denetim_durumu !== 'Çalışma Tamamlandı' && !d.ilk_tamamlanma_at)
          .map(d => ({ ...d, cevap_sayisi: tables.saha_kontrol.filter(r => r.denetim_id === d.id && r.durum).length, foto_sayisi: 0 }))));
      }
      if (rpc[1] === 'aves_silinmis_mi') return route.fulfill(json(200, (state.silinen || []).includes(arg.p_id)));
      if (rpc[1] === 'aves_denetim_sil') {
        const k = tables.denetimler.findIndex(d => d.id === arg.p_id);
        if (!yonetim || k < 0 || tables.denetimler[k].ilk_tamamlanma_at) return route.fulfill(json(403, { message: 'yetki yok' }));
        tables.denetimler.splice(k, 1);
        return route.fulfill(json(200, null));
      }
      if (rpc[1] === 'aves_cihazi_aktiflestir') {
        tables.aktif_cihaz.splice(0, tables.aktif_cihaz.length, { email: profile.email, cihaz_id: arg.p_cihaz });
        return route.fulfill(json(200, null));
      }
    }
    const m = /^\/rest\/v1\/([a-z_]+)$/.exec(url.pathname);
    if (!m || !tables[m[1]]) { entry.unhandled = true; return route.fulfill(json(404, { message: 'sahte sunucuda yok: ' + url.pathname })); }
    const table = tables[m[1]];
    const { params, filters } = parseFilters(url.search);

    // Migration 90 karşılığı: aktif cihaz kayıtlıysa başka cihazdan yazma reddedilir.
    if (state.tekCihaz && method !== 'GET' && ['denetimler', 'saha_kontrol', 'denetim_degisim_gecmisi', 'denetim_fotograflari', 'denetim_teknik_pdf'].includes(m[1])
        && tables.aktif_cihaz[0] && tables.aktif_cihaz[0].cihaz_id !== req.headers()['x-aves-cihaz']) {
      return route.fulfill(json(403, { code: '42501', message: 'AVES_ESKI_CIHAZ: hesap başka cihazda açık' }));
    }
    if (method === 'GET') {
      let rows = table.filter(r => matches(r, filters));
      const limit = Number(params.get('limit') || 1000), offset = Number(params.get('offset') || 0);
      rows = rows.slice(offset, offset + limit);
      const sel = params.get('select');
      if (sel && sel !== '*') rows = rows.map(r => Object.fromEntries(sel.split(',').map(c => [c, r[c]])));
      return route.fulfill(json(200, rows));
    }
    let body = {};
    try { body = JSON.parse(req.postData() || '{}'); } catch { /* boş */ }
    if (method === 'POST') {
      const prefer = req.headers()['prefer'] || '';
      const incoming = Array.isArray(body) ? body : [body];
      if (!state.kisitlariKapat) {
        for (const row of incoming) {
          const mevcut = table.find(r => r.id !== undefined && r.id === row.id);
          const ad = ihlal(m[1], { ...(mevcut || {}), ...row });
          if (ad) return route.fulfill(kisitHatasi(m[1], ad));
        }
      }
      if (state.dogrulaOrnek && m[1] === 'denetimler' && incoming.some(row => row.ornek_alan === 'gecersiz')) {
        return route.fulfill(json(400, { code: '23514', details: null, hint: null,
          message: 'new row for relation "denetimler" violates check constraint "denetimler_ornek_alan_check"' }));
      }
      if (state.dogrulaMd && m[1] === 'denetimler' && incoming.some(row => !['MR', 'MRL'].includes(row.makine_dairesi_tipi))) {
        // Gerçek sunucunun migration 21 kısıtı: Makine dairesi MR/MRL olmalı (PostgREST 400 + 23514).
        return route.fulfill(json(400, { code: '23514', details: null, hint: null,
          message: 'new row for relation "denetimler" violates check constraint "denetimler_makine_dairesi_r15c_check"' }));
      }
      for (const row of incoming) {
        if (m[1] === 'cihaz_senkron_durumu') {
          // Sunucu tetikleyicisi: e-posta oturumdan, zaman sunucudan; (email, cihaz_id) birincil anahtar.
          const yeni = { ...row, email: profile.email, bildirildi_at: now() };
          const k = table.findIndex(r => r.email === profile.email && r.cihaz_id === row.cihaz_id);
          if (k >= 0) table[k] = { ...table[k], ...yeni }; else table.push(yeni);
          continue;
        }
        if (m[1] === 'denetim_teknik_pdf') {
          // Birincil anahtar denetim_id; upsert tek satırı değiştirir, sunucu saatini yazar.
          const k = table.findIndex(r => r.denetim_id === row.denetim_id);
          const yeni = { ...row, updated_at: now() };
          if (k >= 0) table[k] = { ...table[k], ...yeni }; else table.push(yeni);
          continue;
        }
        const i = table.findIndex(r => (r.id ?? null) !== null && r.id === row.id);
        if (i >= 0) { if (!prefer.includes('ignore-duplicates')) table[i] = { ...table[i], ...row, updated_at: stamp() }; }
        else table.push({ ...row, updated_at: m[1] === 'denetimler' ? stamp() : row.updated_at });
      }
      return route.fulfill(json(201, []));
    }
    if (method === 'PATCH') {
      const hit = table.filter(r => matches(r, filters));
      if (!state.kisitlariKapat) {
        for (const r of hit) { const ad = ihlal(m[1], { ...r, ...body }); if (ad) return route.fulfill(kisitHatasi(m[1], ad)); }
      }
      for (const r of hit) Object.assign(r, body, { updated_at: stamp() });
      return route.fulfill(json(200, hit.map(r => ({ ...r }))));
    }
    if (method === 'DELETE') {
      const keep = table.filter(r => !matches(r, filters));
      table.length = 0; table.push(...keep);
      return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*' } });
    }
    return route.fulfill(json(405, {}));
  }
  return { tables, log, state, storage, handle };
}
