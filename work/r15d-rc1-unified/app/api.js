/* ============================================================
   AVES Saha Denetim — Supabase REST katmanı
   Oturum, seçme/yazma, koşullu güncelleme ve silme çağrıları.
   ============================================================ */
'use strict';

/* ================= Supabase REST ================= */
const API = (() => {
  let session = null;
  async function loadSession() { session = await DB.kvGet('session') || null; return session; }
  async function saveSession(s) {
    session = s; oturumBandiCiz(false);
    if (s) await DB.kvSet('session', s); else await DB.kvDel('session');
  }

  // Zayıf sinyalde istek ne cevap ne hata döndürebilir; süresiz bekleyen tek istek bütün gönderimi durdurur.
  function sureliFetch(url, opts) {
    const sure = url.includes('/storage/') ? 180000
      : (CONFIG.istekSureSiniriMs || ((opts.method || 'GET') === 'GET' ? 20000 : 60000));
    const denetleyici = new AbortController();
    const sayac = setTimeout(() => denetleyici.abort(), sure);
    return fetch(url, Object.assign({}, opts, { signal: denetleyici.signal })).then(resp => {
      // Cevap başladıysa bağlantı yaşıyor: büyük gövdenin yavaş inmesine ayrı, uzun süre tanınır.
      clearTimeout(sayac);
      setTimeout(() => denetleyici.abort(), 180000);
      return resp;
    }, error => {
      if (denetleyici.signal.aborted) throw new TypeError('Sunucu yanıt vermedi (süre aşımı)');
      throw error;
    });
  }

  async function authFetch(path, opts = {}, retry = true) {
    const headers = Object.assign({
      'apikey': CONFIG.key,
      'Content-Type': 'application/json',
    }, opts.headers || {});
    const kullanilan = session?.access_token;
    if (session) headers['Authorization'] = 'Bearer ' + session.access_token;
    if (path.startsWith('/rest/v1/')) headers['x-aves-cihaz'] = await getDeviceId(); // tek cihaz kuralı
    const resp = await sureliFetch(CONFIG.url + path, Object.assign({}, opts, { headers }));
    if (resp.status === 401 && retry && session && session.refresh_token) {
      // Bu istek uçarken anahtar yenilendiyse yeniden yenileme; yalnız isteği yeni anahtarla tekrarla.
      const ok = session.access_token !== kullanilan || await refresh();
      if (ok) return authFetch(path, opts, false);
    }
    return resp;
  }

  async function login(email, password) {
    const resp = await sureliFetch(CONFIG.url + '/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: { 'apikey': CONFIG.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error_description || data.msg || 'Giriş başarısız');
    await saveSession({ access_token: data.access_token, refresh_token: data.refresh_token, email: data.user.email });
    return session;
  }

  // Aynı anda 401 alan istekler tek yenilemeyi paylaşır: sunucu yenileme anahtarını her kullanımda değiştirir.
  let yenileme = null;
  function refresh() {
    if (!yenileme) yenileme = anahtariYenile().finally(() => { yenileme = null; });
    return yenileme;
  }

  async function anahtariYenile() {
    const eski = session;
    try {
      // Başka bir sekme oturumu yenilemiş olabilir; eski anahtarı yeniden kullanmak tüm oturumu iptal ettirir.
      const sakli = await DB.kvGet('session');
      if (sakli && sakli.email === eski.email && sakli.refresh_token && sakli.refresh_token !== eski.refresh_token) { session = sakli; return true; }
      const resp = await sureliFetch(CONFIG.url + '/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        headers: { 'apikey': CONFIG.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: eski.refresh_token }),
      });
      if (session !== eski) return !!session; // bu arada çıkış ya da yeni giriş yapıldı
      if (!resp.ok) {
        // 400/401/403: oturum sunucuda iptal edilmiş, yeniden giriş şart. Ağ ve sunucu hataları geçicidir.
        if ([400, 401, 403].includes(resp.status)) oturumBandiCiz(true);
        return false;
      }
      const data = await resp.json();
      await saveSession({ access_token: data.access_token, refresh_token: data.refresh_token, email: data.user.email });
      return true;
    } catch { return false; }
  }

  async function logout() { await saveSession(null); }

  async function select(table, query) {
    const resp = await authFetch(`/rest/v1/${table}?${query}`, { method: 'GET' });
    if (!resp.ok) {
      const err = new Error(`${table} okunamadı (${resp.status})`);
      err.status = resp.status;
      throw err;
    }
    return resp.json();
  }

  async function selectPaged(table, query, pageSize = 500) {
    const all = [];
    let offset = 0;
    while (true) {
      const pageQuery = `${query}${query ? '&' : ''}limit=${pageSize}&offset=${offset}`;
      const rows = await select(table, pageQuery);
      all.push(...rows);
      if (rows.length < pageSize) break;
      offset += pageSize;
    }
    return all;
  }

  async function upsert(table, rows) {
    const resp = await authFetch(`/rest/v1/${table}`, {
      method: 'POST',
      // Geçmiş eklemeli ve değiştirilemezdir. Belirsiz ağ sonucundan sonra aynı
      // olay yeniden gönderilirse mevcut satırı UPDATE etmeye çalışmadan geçilir.
      headers: { 'Prefer': `${table === 'denetim_degisim_gecmisi' ? 'resolution=ignore-duplicates' : 'resolution=merge-duplicates'},return=minimal` },
      body: JSON.stringify(rows),
    });
    if (!resp.ok) {
      const t = await resp.text();
      const err = new Error(`${table} yazılamadı (${resp.status}): ${t.slice(0,200)}`);
      err.status = resp.status;
      throw err;
    }
  }

  async function rpc(name, args) {
    const resp = await authFetch(`/rest/v1/rpc/${name}`, { method: 'POST', body: JSON.stringify(args || {}) });
    if (!resp.ok) {
      const err = new Error(`${name} çalıştırılamadı (${resp.status})`);
      err.status = resp.status;
      throw err;
    }
    const metin = await resp.text();
    return metin ? JSON.parse(metin) : null;
  }

  async function insertIgnoreDuplicates(table, rows) {
    const resp = await authFetch(`/rest/v1/${table}`, {
      method: 'POST',
      headers: { 'Prefer': 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify(rows),
    });
    if (!resp.ok) {
      const text = await resp.text();
      const err = new Error(`${table} eklenemedi (${resp.status}): ${text.slice(0,200)}`);
      err.status = resp.status;
      throw err;
    }
  }

  async function conditionalUpdate(table, id, expectedUpdatedAt, patch, confirmationFields = Object.keys(patch || {})) {
    if (!table || !id || !expectedUpdatedAt || !patch || typeof patch !== 'object') {
      const err = new Error('Koşullu güncelleme için kayıt sürümü doğrulanamadı');
      err.status = 409;
      throw err;
    }
    const query = `id=eq.${encodeURIComponent(id)}&updated_at=eq.${encodeURIComponent(expectedUpdatedAt)}`;
    // Sunucu "+00:00", cihaz "Z" yazar; aynı an metin olarak farklı görünmesin.
    const ayniDeger = (field, a, b) => (field.endsWith('_at') && a && b)
      ? Date.parse(a) === Date.parse(b)
      : stableStringify(a ?? null) === stableStringify(b ?? null);
    const confirmApplied = async () => {
      const fields = [...new Set((confirmationFields || []).filter(field =>
        field !== 'updated_at' && field !== 'duzeltme_baslatildi_at' && !field.startsWith('son_degistiren_') &&
        Object.prototype.hasOwnProperty.call(patch, field)))];
      if (!fields.length) return null;
      let current;
      try {
        const selectedFields = [...new Set([...fields, 'updated_at'])];
        const check = await authFetch(`/rest/v1/${table}?select=${encodeURIComponent(selectedFields.join(','))}&id=eq.${encodeURIComponent(id)}&limit=1`);
        if (!check.ok) throw new Error(String(check.status));
        current = await check.json();
      } catch {
        throw new TypeError('Güncellemenin sonucu doğrulanamadı ve cihazdaki veri korundu; yeniden denenecek.');
      }
      if (!Array.isArray(current) || current.length !== 1 ||
          !fields.every(field => ayniDeger(field, current[0][field], patch[field]))) return null;
      return current[0];
    };
    let resp;
    try {
      resp = await authFetch(`/rest/v1/${table}?${query}`, {
        method: 'PATCH',
        headers: { 'Prefer': 'return=representation' },
        body: JSON.stringify(patch),
      });
    } catch {
      const confirmed = await confirmApplied();
      if (confirmed) return confirmed;
      // Bağlantı kopması çakışma değildir: durum kodu verilmez, kalem sırada kalıp yeniden denenir.
      throw new TypeError('Sunucu yanıtı alınamadı; güncellemenin sonucu doğrulanamadı ve cihazdaki veri korundu, yeniden denenecek.');
    }
    if (!resp.ok) {
      const text = await resp.text();
      const err = new Error(`${table} koşullu güncellenemedi (${resp.status}): ${text.slice(0,200)}`);
      err.status = resp.status;
      throw err;
    }
    let rows;
    try { rows = await resp.json(); }
    catch {
      const confirmed = await confirmApplied();
      if (confirmed) return confirmed;
      throw new TypeError('Koşullu güncellemenin sonucu alınamadı; yerel kayıt korunuyor, yeniden denenecek.');
    }
    if (!Array.isArray(rows) || rows.length !== 1) {
      const confirmed = await confirmApplied();
      if (confirmed) return confirmed;
      const err = new Error('Kayıt başka bir oturumda değişti; cihazdaki FR.65 verisi korunuyor. Senkron merkezinden inceleyin.');
      err.status = 409;
      throw err;
    }
    return rows[0];
  }

  async function del(table, filter) {
    const resp = await authFetch(`/rest/v1/${table}?${filter}`, { method: 'DELETE' });
    if (!resp.ok) {
      const err = new Error(`${table} silinemedi (${resp.status}): ${(await resp.text()).slice(0,200)}`);
      err.status = resp.status;
      throw err;
    }
  }

  return { loadSession, login, logout, rpc, select, selectPaged, upsert, insertIgnoreDuplicates, conditionalUpdate, del, authFetch,
    get email() { return session ? session.email : null; },
    get loggedIn() { return !!session; } };
})();

