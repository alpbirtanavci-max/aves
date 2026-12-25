/* ============================================================
   AVES Saha Denetim — senkronizasyon
   Outbox gönderimi, çekme, Senkron Merkezi (Sync).
   ============================================================ */
'use strict';

/* ================= Sync ================= */
const Sync = (() => {
  let running = false;
  let pushRunning = false;
  let pushTimer = null;

  const KORUNAN_DURUMLAR = ['conflict', 'forbidden', 'rejected'];

  const DURUM_DAYANAGI = ['denetim_durumu', 'calisma_tamamlandi_at', 'butunluk_hash', 'duzeltme_oturumu_id', 'denetim_adresi'];
  // Mührün kapsadığı künye: geçmişte tutulmadığı için gönderilecek kayıtla karşılaştırılır.
  const MUHUR_KUNYESI = ['modul', 'musteri_unvani', 'asansor_seri_no', 'denetim_tarihi', 'denetimi_yapan'];
  const durumDegeri = (alan, deger) => !deger ? null : (alan.endsWith('_at') ? Date.parse(deger) : String(deger));

  async function retrySafeFr65Conflicts() {
    if (typeof AVES_FR65_SAHA_TOOLS === 'undefined') return 0;
    const items = (await DB.outboxAll())
      .filter(item => item.sync_status === 'conflict' && item.last_error_code === 409 &&
        item.table === 'denetimler' && item.conditional_update &&
        (item.conditional_update.fields?.includes('denetim_form_kayitlari') ||
          item.conditional_update.fields?.includes('denetim_durumu')) &&
        item.rows?.[0]?.denetim_form_kayitlari?.saha_veri_akisi === 'fr65_saha_v1')
      .sort((a, b) => a.seq - b.seq);
    let recovered = 0;
    for (const item of items) {
      try {
        const history = await DB.allByIndex('gecmis', 'byDenetim', item.inspection_id);
        const linkedIds = new Set(item.history_event_ids || []);
        let matchingHistory = history.filter(event => linkedIds.has(event.id));
        if (!matchingHistory.length) matchingHistory = history.filter(event =>
          event.created_at === item.created_at && event.islem_turu === 'denetim_guncelleme');
        if (matchingHistory.length !== 1) continue;
        const previous = matchingHistory[0].onceki_deger;
        const previousCapture = previous?.denetim_form_kayitlari;
        const formIslemi = item.conditional_update.fields.includes('denetim_form_kayitlari');
        const remoteRows = await API.select('denetimler',
          `select=id,updated_at,denetim_form_kayitlari,teknik_dosya_kayitlari${formIslemi ? '' : `,${[...DURUM_DAYANAGI, ...MUHUR_KUNYESI].join(',')}`}&id=eq.${encodeURIComponent(item.inspection_id)}&limit=1`);
        if (remoteRows.length !== 1 || !remoteRows[0].updated_at ||
            !AVES_FR65_SAHA_TOOLS.sameCapture(previousCapture, remoteRows[0].denetim_form_kayitlari)) continue;

        if (!formIslemi) {
          // Durum değişikliği: sunucunun durumu da, ölçüleri de bu cihazın gördüğüyle aynı olmalı.
          const ayni = DURUM_DAYANAGI.every(alan => durumDegeri(alan, previous[alan]) === durumDegeri(alan, remoteRows[0][alan])) &&
            MUHUR_KUNYESI.every(alan => durumDegeri(alan, item.rows[0][alan]) === durumDegeri(alan, remoteRows[0][alan])) &&
            AVES_FR65_SAHA_TOOLS.sameCapture(item.rows[0].denetim_form_kayitlari, remoteRows[0].denetim_form_kayitlari);
          if (!ayni) continue;
          item.conditional_update.expected_updated_at = remoteRows[0].updated_at;
          item.sync_status = 'retry';
          item.last_error_code = null;
          item.last_error_message = null;
          await DB.outboxPut(item);
          recovered++;
          continue;
        }

        // The remote FR.65 snapshot still equals this operation's recorded base.
        // Only the row version drifted, so merge this capture into the latest remote
        // form objects and retain any unrelated form data before retrying.
        const row = item.rows[0];
        row.denetim_form_kayitlari = AVES_FR65_SAHA_TOOLS.mergeCapture(
          remoteRows[0].denetim_form_kayitlari, row.denetim_form_kayitlari);
        row.teknik_dosya_kayitlari = AVES_FR65_SAHA_TOOLS.mergeTechnicalRecord(
          remoteRows[0].teknik_dosya_kayitlari, row.teknik_dosya_kayitlari, row.denetim_form_kayitlari);
        item.conditional_update.expected_updated_at = remoteRows[0].updated_at;
        item.sync_status = 'retry';
        item.last_error_code = null;
        item.last_error_message = null;
        await DB.outboxPut(item);
        recovered++;
      } catch (error) {
        // An unverifiable conflict remains protected; do not guess or overwrite.
        console.warn('FR.65 çakışması güvenli biçimde yeniden eşleştirilemedi', error.message);
      }
    }
    return recovered;
  }

  async function reconcileFr65ServerVersion(item, serverRow) {
    const submitted = item.rows?.[0];
    const clientVersion = submitted?.updated_at;
    const serverVersion = serverRow?.updated_at;
    if (!submitted?.denetim_form_kayitlari ||
        submitted.denetim_form_kayitlari.saha_veri_akisi !== 'fr65_saha_v1' ||
        !clientVersion || !serverVersion || clientVersion === serverVersion) return;

    const allItems = await DB.outboxAll();
    const rebased = AVES_FR65_SAHA_TOOLS.rebaseFollowingUpdates(allItems, item, serverVersion);
    for (const following of rebased) await DB.outboxPut(following);

    const hasLaterUpdate = allItems.some(next => next.seq > item.seq && next.inspection_id === item.inspection_id &&
      next.table === 'denetimler' && next.conditional_update);
    if (!hasLaterUpdate) {
      const local = await DB.get('denetimler', submitted.id);
      if (local && String(local.updated_at || '') === String(clientVersion)) {
        local.updated_at = serverVersion;
        await DB.put('denetimler', local);
      }
    }
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('aves:fr65-server-version', {
        detail: { inspectionId: item.inspection_id, clientVersion, serverVersion },
      }));
    }
  }

  async function korunanKalemler() {
    return (await DB.outboxAll()).filter(it => KORUNAN_DURUMLAR.includes(it.sync_status));
  }

  async function updatePill() {
    const pill = document.getElementById('syncPill');
    const label = document.getElementById('syncLabel');
    if (!pill || !label) return;
    const outbox = await DB.outboxAll();
    const n = outbox.length;
    const foto = await bekleyenFotoSayisi();
    const warning = await DB.kvGet('sync_warning');
    const pdfByDenetim = await bekleyenTeknikPdfOzeti();
    const pdfToplam = [...pdfByDenetim.values()].reduce((sum, item) => sum + item.total, 0);
    const pdfCakisma = [...pdfByDenetim.values()].reduce((sum, item) => sum + item.conflict, 0);
    // KV yazılmadan uygulama kapanmış olabilir; gerçek outbox durumu esastır.
    const korunan = outbox.filter(it => KORUNAN_DURUMLAR.includes(it.sync_status));
    const uyariVar = !!warning || korunan.length > 0 || pdfCakisma > 0;
    if (!navigator.onLine) {
      pill.className = 'syncpill offline';
      label.textContent = n + pdfToplam + foto > 0 ? `İnternet yok · ${n + pdfToplam + foto} yedeklenmedi` : 'Çevrimdışı';
    } else if (uyariVar) {
      pill.className = 'syncpill error';
      const cakisma = warning ? warning.kind === 'conflict' : (pdfCakisma > 0 || korunan.some(x => x.sync_status === 'conflict'));
      const reddedildi = !cakisma && korunan.some(x => x.sync_status === 'rejected');
      label.textContent = (cakisma ? 'Çakışma uyarısı' : reddedildi ? 'Reddedilen kayıt' : 'Yetki uyarısı') + ' · dokun';
    } else if (n + pdfToplam + foto > 0) {
      pill.className = 'syncpill pending';
      label.textContent = `${n + pdfToplam + foto} yedeklenmedi`;
    } else {
      pill.className = 'syncpill';
      label.textContent = 'Senkron';
    }
    guvenceBariCiz().catch(() => {});
  }

  // ---- Veri güvencesi: ekranda hep görünen "verim sunucuda mı?" durumu + karşılaştırmalı doğrulama ----
  function bekleyenMi(it) { return !it.sync_status || BEKLEYEN_DURUMLAR.includes(it.sync_status); }

  async function guvenceGirdisi() {
    const outbox = await DB.outboxAll();
    const bekleyenler = outbox.filter(bekleyenMi);
    const damgalar = bekleyenler.map(it => Number(it.ts) || Date.parse(it.created_at || '')).filter(Number.isFinite);
    const pdf = [...(await bekleyenTeknikPdfOzeti()).values()].reduce((a, b) => a + b.total, 0);
    const persist = await DB.kvGet('storage_persist');
    const esik = await DB.kvGet('veri_guvence_esik_ms');
    return {
      bekleyen: bekleyenler.length,
      korunan: outbox.filter(it => KORUNAN_DURUMLAR.includes(it.sync_status)).length,
      bekleyenFoto: await bekleyenFotoSayisi(),
      bekleyenPdf: pdf,
      enEskiMs: damgalar.length ? Date.now() - Math.min(...damgalar) : null,
      cevrimici: navigator.onLine,
      dogrulama: await DB.kvGet('dogrulama_son'),
      kalicidepo: persist && persist.supported && persist.granted === false ? false : true,
      esikMs: Number.isFinite(esik) ? esik : undefined,
    };
  }

  async function guvenceBariCiz() {
    const bar = document.getElementById('veriGuvenceBar');
    if (!bar || !window.AVES_VERI_GUVENCE) return;
    if (!API.loggedIn) { bar.hidden = true; return; }
    const g = AVES_VERI_GUVENCE.durum(await guvenceGirdisi());
    // Açık denetim demo ise bunu açıkça söyle: bu veri sunucuda OLMAYACAK (yanlış güven vermesin).
    if (typeof UI !== 'undefined' && UI.currentDenetimId && await AVES_DEMO.mu(UI.currentDenetimId)) {
      bar.hidden = false;
      bar.dataset.seviye = 'demo';
      bar.textContent = '';
      const metin = document.createElement('span');
      const baslik = document.createElement('b');
      baslik.textContent = 'DEMO denetim · gerçek değildir';
      const detay = document.createElement('small');
      detay.textContent = 'Bu kayıt yedeklenmez.';
      metin.append(baslik, detay);
      bar.append(metin);
      return;
    }
    bar.hidden = false;
    bar.dataset.seviye = g.seviye;
    bar.textContent = '';
    const metin = document.createElement('span');
    const baslik = document.createElement('b');
    baslik.textContent = g.baslik;
    const detay = document.createElement('small');
    detay.textContent = g.detay;
    metin.append(baslik, detay);
    bar.append(metin);
    if (g.eylem) {
      const dugme = document.createElement('button');
      dugme.type = 'button';
      dugme.className = 'guvence-eylem';
      dugme.textContent = g.eylem === 'gonder' ? 'Şimdi gönder' : 'İncele';
      dugme.onclick = async () => {
        if (g.eylem !== 'gonder') { syncCenter(); return; }
        if (!navigator.onLine) { toast('Çevrimdışısınız — bağlantı gelince otomatik gönderilir'); return; }
        dugme.disabled = true;
        toast('Yedekleniyor…');
        const ok = await full();
        toast(await sonucMesaji(ok));
        await updatePill();
      };
      bar.append(dugme);
    }
  }

  // Denetimin cihazdaki kopyası ile sunucudaki kopyasını karşılaştırır; sonuç "doğrulandı" kanıtıdır.
  async function dogrula(denetimId) {
    if (await AVES_DEMO.mu(denetimId)) return null; // demo kayıt sunucuda yoktur
    if (!denetimId || !navigator.onLine || !API.loggedIn || !window.AVES_VERI_GUVENCE) return null;
    const yerel = await DB.get('denetimler', denetimId);
    if (!yerel) return null;
    const enc = encodeURIComponent(denetimId);
    const satir = (await API.select('denetimler', `select=id,denetim_durumu,denetim_form_kayitlari&id=eq.${enc}&limit=1`))[0] || null;
    let sunucu = null;
    if (satir) {
      const maddeler = await API.select('saha_kontrol', `select=madde_id,durum&denetim_id=eq.${enc}`);
      sunucu = { durum: satir.denetim_durumu, maddeler, formlar: (satir.denetim_form_kayitlari && satir.denetim_form_kayitlari.forms) || null };
    }
    const yerelMaddeler = (await DB.allByIndex('saha', 'byDenetim', denetimId)).map(r => ({ madde_id: r.madde_id, durum: r.durum }));
    const sonuc = AVES_VERI_GUVENCE.karsilastir(
      { durum: yerel.denetim_durumu, maddeler: yerelMaddeler, formlar: (yerel.denetim_form_kayitlari && yerel.denetim_form_kayitlari.forms) || null }, sunucu);
    const kayit = { id: denetimId, at: new Date().toISOString(), ok: sonuc.ok, farklar: sonuc.farklar };
    await DB.kvSet('dogrulama_son', kayit);
    await guvenceBariCiz();
    return kayit;
  }

  // Tamamlamadan önce: önce gönder, sonra sunucuyla karşılaştır. { devam, neden } döner (devam=false → kullanıcıya sorulur).
  async function tamamlamaGuvencesi(denetimId) {
    if (await AVES_DEMO.mu(denetimId)) return { devam: true, demo: true }; // demo: sunucu doğrulaması yok, yedek istenmez
    if (navigator.onLine && API.loggedIn) { try { await full(); } catch { /* aşağıda durum yine ölçülür */ } }
    const ozet = await denetimSyncOzeti(denetimId);
    const foto = (await bekleyenFotoOzeti()).get(denetimId) || 0;
    const pdf = (await bekleyenTeknikPdfOzeti()).get(denetimId);
    if (ozet.items.length) return { devam: false, neden: `${ozet.items.length} kayıt yedeklenemedi` };
    if (foto) return { devam: false, neden: `${foto} fotoğraf yedeklenemedi` };
    if (pdf && pdf.total) return { devam: false, neden: 'Teknik PDF yedeklenemedi' };
    if (!navigator.onLine || !API.loggedIn) return { devam: false, neden: 'İnternet yok; yedek doğrulanamadı' };
    let dogrulama = null;
    try { dogrulama = await dogrula(denetimId); }
    catch (error) { return { devam: false, neden: `Yedek doğrulaması yapılamadı (${error.message || 'bağlantı hatası'})` }; }
    if (!dogrulama) return { devam: false, neden: 'Yedek doğrulaması yapılamadı' };
    if (!dogrulama.ok) return { devam: false, neden: `Yedek ekrandakinden farklı: ${dogrulama.farklar.slice(0, 3).join(' · ')}` };
    return { devam: true, dogrulama };
  }

  async function pendingRows(table) {
    const items = await DB.outboxAll();
    const map = new Map();
    for (const item of items) {
      if (item.table !== table || item.op === 'delete') continue;
      for (const row of (item.rows || [])) if (row && row.id) map.set(row.id, row);
    }
    return map;
  }

  // PostgREST 400 + Postgres doğrulama hatası (23514 check, 23502 not-null, 22xxx veri biçimi) tekrar denemekle düzelmez.
  // 23503 (yabancı anahtar) ve 23505 (benzersiz) sıra/çakışma kaynaklı olabileceğinden burada sayılmaz.
  function kaliciDogrulamaReddi(error) {
    if (!error || error.status !== 400) return false;
    return /"code"\s*:\s*"(23514|23502|22\d{3})"/.test(String(error.message || ''));
  }

  // Fotoğraflar kuyruktan ayrı durur; denetim ekranı açılmasa da her eşitleme turunda gönderilir.
  async function fotoGonder() {
    if (typeof bekleyenFotograflariYukle !== 'function' || !navigator.onLine || !API.loggedIn) return;
    try {
      await bekleyenFotograflariYukle();
      const kalan = [...(await bekleyenFotoOzeti()).values()].reduce((a, b) => a + b, 0);
      await DB.kvSet('bekleyen_foto_sayi', kalan);
    } catch (error) { console.warn('Fotoğraf aktarımı sürecek; cihazdaki dosya korundu', error); }
  }

  // Aynı cihazda iki sekme aynı kuyruğu aynı anda göndermez.
  async function pushOutbox() {
    if (!navigator.locks) return kuyruguGonder();
    return navigator.locks.request('aves-gonderim', { ifAvailable: true }, kilit => (kilit ? kuyruguGonder() : false));
  }

  async function kuyruguGonder() {
    // Başka bir gönderim sürüyorsa bunu "tamamlandı" sayma; aksi halde eşzamanlı
    // full() çağrısı henüz gönderilmemiş yerel kayıtların üstüne PULL yapabilir.
    if (pushRunning) return false;
    if (!navigator.onLine || !API.loggedIn) return false;
    pushRunning = true;
    let allSent = true;
    let gonderilen = 0;
    const atlananDenetimler = new Set();
    try {
      await silinenleriKaldir((await DB.outboxAll()).map(i => i.inspection_id));
      await retrySafeFr65Conflicts();
      const kuyruk = await DB.outboxAll();
      const items = kuyruk.filter(item =>
        !item.sync_status || ['pending', 'retry', 'sending'].includes(item.sync_status)
      );
      // Denetim bilgisi çakışmadayken sonraki kayıtları da bekler: tam satır gönderimi diğer cihazın değerlerini ezer.
      const cakisanKayitlar = new Set(kuyruk.filter(i => i.table === 'denetimler' && i.sync_status === 'conflict').map(i => i.inspection_id));
      // Hesap başka cihazdaysa hiçbir şey gönderilmez; kuyruk olduğu gibi bekler.
      if (items.length && typeof cihazKontrol === 'function' && await cihazKontrol()) return false;
      for (const queued of items) {
        // Önceki kalemin senkronu bu kalemi (ör. expected_updated_at) yeniden eşlemiş olabilir;
        // başta okunan eski kopya DB'deki güncel kalemi ezmesin diye her turda yeniden okunur.
        const item = await DB.outboxGet(queued.seq);
        if (!item || (item.sync_status && !['pending', 'retry', 'sending'].includes(item.sync_status))) continue;
        if (item.inspection_id && atlananDenetimler.has(item.inspection_id)) continue;
        if (item.table === 'denetimler' && item.inspection_id && cakisanKayitlar.has(item.inspection_id)) continue;
        try {
          item.sync_status = 'sending';
          item.attempt_count = (item.attempt_count || 0) + 1;
          item.last_attempt_at = new Date().toISOString();
          await DB.outboxPut(item);
          if (item.table === 'denetimler' && item.rows?.[0]?.denetim_durumu === 'Çalışma Tamamlandı' &&
              typeof denetimFotograflariniOnceGonder === 'function') await denetimFotograflariniOnceGonder(item.rows[0].id);
          if (item.op === 'delete') {
            await API.del(item.table, item.filter);
            const m = (item.filter || '').match(/id=eq\.(.+)/);
            if (m) {
              const deleted = (await DB.kvGet('deleted_ids')) || [];
              await DB.kvSet('deleted_ids', deleted.filter(x => x !== m[1]));
            }
          } else if (item.insert_only) {
            const rows = item.rows || [];
            if (item.table !== 'denetimler' || rows.length !== 1 || !rows[0].id ||
                rows[0].denetim_form_kayitlari?.saha_veri_akisi !== 'fr65_saha_v1') {
              const err = new Error('FR.65 yeni kaydı yedeklenemedi; kayıt duruyor.');
              err.status = 409;
              throw err;
            }
            await API.insertIgnoreDuplicates(item.table, rows);
            // Sunucu updated_at'i kendisi damgalar; sıradaki koşullu güncellemeler yanlış 409 almasın diye eşle.
            try {
              const created = await API.select('denetimler', `select=id,updated_at&id=eq.${encodeURIComponent(rows[0].id)}&limit=1`);
              if (created.length === 1) await reconcileFr65ServerVersion(item, created[0]);
            } catch (error) { console.warn('FR.65 yeni kayıt sürümü eşlenemedi', error.message); }
          } else if (item.conditional_update) {
            const rows = item.rows || [];
            const condition = item.conditional_update;
            const allowedFields = new Set([
              'denetim_form_kayitlari', 'teknik_dosya_kayitlari', 'updated_at',
              'beyan_yuku_kg', 'kapasite_kisi', 'beyan_hizi_ms', 'durak_sayisi', 'bina_asansor_sayisi',
              'denetim_durumu', 'calisma_tamamlandi_at', 'duzeltme_oturumu_id',
              'duzeltme_nedeni', 'duzeltme_baslatildi_at', 'duzeltme_baslatan_email', 'arsive_aktarildi_at', 'arsive_aktaran_email',
              'asansor_seri_no', 'denetim_adresi', 'asansor_kimlik_no', 'dosya_no',
              'duzeltme_baslatan_ad', 'butunluk_ozeti', 'butunluk_hash', 'butunluk_hesaplandi_at',
              'son_degistiren_email', 'son_degistiren_ad', 'son_degistiren_rol', 'son_degistiren_at',
              'fotograf_arsiv_son_indirme_at', 'fotograf_arsiv_son_indirme_by', 'fotograf_arsiv_temizlendi_at', 'fotograf_arsiv_temizlendi_by', 'fotograf_arsiv_temizlenen_adet',
            ]);
            if (item.table !== 'denetimler' || rows.length !== 1 || !rows[0].id ||
                !rows[0].denetim_form_kayitlari || rows[0].denetim_form_kayitlari.saha_veri_akisi !== 'fr65_saha_v1' ||
                !Array.isArray(condition.fields) || !condition.fields.length ||
                !condition.expected_updated_at || condition.fields.some(field =>
                  !allowedFields.has(field) || !Object.prototype.hasOwnProperty.call(rows[0], field))) {
              const err = new Error('FR.65 kaydı yedeklenemedi; kayıt duruyor.');
              err.status = 409;
              throw err;
            }
            const patch = {};
            for (const field of condition.fields) patch[field] = rows[0][field];
            for (const field of ['son_degistiren_email', 'son_degistiren_ad', 'son_degistiren_rol', 'son_degistiren_at']) {
              patch[field] = rows[0][field] ?? null;
            }
            const serverRow = await API.conditionalUpdate(item.table, rows[0].id, condition.expected_updated_at, patch, condition.fields);
            await reconcileFr65ServerVersion(item, serverRow);
          } else {
            await API.upsert(item.table, item.rows);
          }
          await DB.outboxDel(item.seq);
          gonderilen++;
        } catch (e) {
          if (String(e && e.message).includes('AVES_ESKI_CIHAZ')) {
            item.sync_status = 'pending';
            await DB.outboxPut(item);
            if (typeof cihazDurumunuYaz === 'function') await cihazDurumunuYaz(true);
            allSent = false;
            break;
          }
          if (kaliciDogrulamaReddi(e)) {
            // Sunucu kaydı kalıcı olarak reddetti (ör. check/not-null kısıtı). Aynı denetimin kalan işlemleri
            // onsuz anlamsızdır; hepsi cihazda korunur, diğer denetimlerin gönderimi sürer.
            const reddedilenDenetim = item.inspection_id || null;
            item.sync_status = 'rejected';
            item.last_error_code = e.status;
            item.last_error_message = e.message;
            item.rejected_at = new Date().toISOString();
            await DB.outboxPut(item);
            if (reddedilenDenetim) {
              atlananDenetimler.add(reddedilenDenetim);
              for (const sonraki of await DB.outboxAll()) {
                if (sonraki.seq === item.seq || sonraki.inspection_id !== reddedilenDenetim) continue;
                if (sonraki.sync_status && !['pending', 'retry', 'sending'].includes(sonraki.sync_status)) continue;
                sonraki.sync_status = 'rejected';
                sonraki.last_error_code = e.status;
                sonraki.last_error_message = 'Bağlı denetim kaydı yedeklenemedi; düzeltilince birlikte gönderilecek.';
                sonraki.rejected_at = item.rejected_at;
                await DB.outboxPut(sonraki);
              }
            }
            const warning = {
              kind: 'rejected',
              message: 'Bir denetim yedeklenemedi; duruyor. Senkron düğmesinden düzeltin.',
              ts: Date.now(),
            };
            await DB.kvSet('sync_warning', warning);
            console.warn('Sunucu kaydı reddetti, cihazda korundu:', item.table, e.message);
            allSent = false;
            continue;
          }
          if (e.status === 403) {
            item.sync_status = 'forbidden';
            item.last_error_code = 403;
            item.last_error_message = e.message;
            await DB.outboxPut(item);
            const warning = {
              kind: 'forbidden',
              message: 'Yetki uyuşmazlığı olan yerel kayıt silinmedi; inceleme gerekiyor.',
              ts: Date.now(),
            };
            await DB.kvSet('sync_warning', warning);
            console.warn('Yetkisiz senkron işlemi cihazda korundu:', item.table);
            toast(warning.message);
            allSent = false;
            // Yalnız bu denetimin kalanı bekler (ör. sunucuda silinmiş denetim); diğer denetimlerin gönderimi sürer.
            if (!item.inspection_id) break;
            atlananDenetimler.add(item.inspection_id);
            continue;
          }
          if (e.status === 409) {
            item.sync_status = 'conflict';
            item.last_error_code = 409;
            item.last_error_message = e.message;
            await DB.outboxPut(item);
            const warning = {
              kind: 'conflict',
              message: 'Aynı kayıt iki yerden değiştirilmiş olabilir. Cevabınız silinmedi; çakışma incelemesi gerekiyor.',
              ts: Date.now(),
            };
            await DB.kvSet('sync_warning', warning);
            console.warn('Senkron çakışması cihazda korundu:', item.table);
            toast(warning.message);
            allSent = false;
            // Yalnız bu denetimin kalanı bekler (ör. sunucuda silinmiş denetim); diğer denetimlerin gönderimi sürer.
            if (!item.inspection_id) break;
            atlananDenetimler.add(item.inspection_id);
            continue;
          }
          item.sync_status = 'retry';
          item.last_error_code = e.status || null;
          item.last_error_message = e.message;
          await DB.outboxPut(item);
          allSent = false;
          console.warn('Senkron duraksadı:', e.message);
          // Sunucu cevap verip reddettiyse yalnız bu denetim bekler; bağlantı ya da oturum yoksa hepsi bekler.
          if (!e.status || e.status === 401 || !item.inspection_id) break;
          atlananDenetimler.add(item.inspection_id);
          continue; // denetim içi sıra korunur
        }
        await updatePill();
      }
      const remaining = await DB.outboxAll();
      const warning = await DB.kvGet('sync_warning');
      if (warning?.kind === 'conflict' && !remaining.some(item => item.sync_status === 'conflict')) {
        await DB.kvDel('sync_warning');
      } else if (warning?.kind === 'forbidden' && !remaining.some(item => item.sync_status === 'forbidden')) {
        await DB.kvDel('sync_warning');
      } else if (warning?.kind === 'rejected' && !remaining.some(item => item.sync_status === 'rejected')) {
        await DB.kvDel('sync_warning');
      }
    } finally {
      pushRunning = false;
      // Yeni işlem gittiyse eski "doğrulandı" kaydı geçersizdir; sunucu kopyası yeniden karşılaştırılır.
      if (gonderilen > 0) { try { await DB.kvDel('dogrulama_son'); } catch { /* en iyi çaba */ } }
      await updatePill();
      // Kuyruk boşaldıysa açık denetimin sunucu kopyası hemen karşılaştırılır ("doğrulandı" kanıtı kendiliğinden gelir).
      if (gonderilen > 0 && UI.currentDenetimId) {
        DB.outboxCount().then(kalan => (kalan === 0 ? dogrula(UI.currentDenetimId) : null))
          .catch(error => console.warn('Yedek doğrulaması yapılamadı', error.message));
      }
      durumBildir();
      if (typeof UI !== 'undefined' && UI.refresh && UI.canRefreshSafely()) UI.refresh();
    }
    return allSent && (await DB.outboxCount()) === 0;
  }

  // Teknik PDF gönderimi: bağlı denetim sunucuya gittikten sonra (teknik-pdf.js kendisi de kontrol eder).
  async function pdfGonder() {
    if (!window.AVES_TEKNIK_PDF) return;
    try { await window.AVES_TEKNIK_PDF.pushPending(); }
    catch (error) { console.warn('Teknik PDF aktarımı sürecek; cihazdaki dosya korundu', error); }
  }

  // Sunucunun reddettiği denetimi (ör. Makine dairesi tipi eksik) kullanıcının seçtiği değerle düzeltir ve
  // o denetimin korunan işlemlerini yeniden gönderime alır. Saha cevaplarına dokunulmaz.
  async function reddedileniDuzelt(denetimId, makineDairesi) {
    if (makineDairesi != null && !['MR', 'MRL'].includes(makineDairesi)) throw new Error('Makine dairesi tipi MR veya MRL olmalı');
    if (makineDairesi != null) {
      const local = await DB.get('denetimler', denetimId);
      if (local) { local.makine_dairesi_tipi = makineDairesi; await DB.put('denetimler', local); }
    }
    let n = 0;
    for (const item of await DB.outboxAll()) {
      if (item.inspection_id !== denetimId || item.sync_status !== 'rejected') continue;
      if (makineDairesi != null && item.table === 'denetimler') {
        for (const row of (item.rows || [])) if (row && row.id === denetimId) row.makine_dairesi_tipi = makineDairesi;
      }
      item.sync_status = 'retry';
      item.last_error_code = null;
      item.last_error_message = null;
      delete item.rejected_at;
      await DB.outboxPut(item);
      n++;
    }
    const kalan = (await DB.outboxAll()).some(item => item.sync_status === 'rejected');
    if (!kalan && (await DB.kvGet('sync_warning'))?.kind === 'rejected') await DB.kvDel('sync_warning');
    await updatePill();
    return n;
  }

  function schedulePush(delay = 900) {
    if (!navigator.onLine || !API.loggedIn) { updatePill(); return; }
    clearTimeout(pushTimer);
    pushTimer = setTimeout(async () => {
      await pushOutbox();
      await pdfGonder();
      await fotoGonder();
      if (typeof cihazPasifMi === 'function' && await cihazPasifMi()) return; // devralınana kadar yeniden denenmez
      const retryableItems = (await DB.outboxAll()).filter(item =>
        !item.sync_status || ['pending', 'retry', 'sending'].includes(item.sync_status)
      );
      if (retryableItems.length) {
        const maxAttempt = Math.max(...retryableItems.map(item => item.attempt_count || 0));
        const backoff = Math.min(60000, 1800 * (2 ** Math.min(maxAttempt, 5)));
        schedulePush(backoff);
      }
    }, delay);
  }

  const KUTUPHANE_VER = 10; // R15D: 81-71/81-73 fiziksel bölüm güvenlik eşlemesi
  const surumAnahtari = (rows) => (rows || [])
    .slice()
    .sort((a,b) => (a.bolum || '').localeCompare(b.bolum || ''))
    .map(r => `${r.bolum}:${r.surum}`)
    .join('|');

  async function sunucuBolumSurumleri() {
    const rows = await API.select(
      'kutuphane_bolum_surumleri',
      'select=bolum,surum,updated_at&order=bolum.asc&limit=100'
    );
    return { rows, key: surumAnahtari(rows) };
  }

  async function pullKutuphane(force = false) {
    const have = await DB.kvGet('kutuphane_ok');
    const ver = await DB.kvGet('kutuphane_ver');
    const localServerKey = await DB.kvGet('kutuphane_sunucu_surumleri');
    let server = null;
    try {
      server = await sunucuBolumSurumleri();
    } catch (e) {
      console.warn('Bölüm sürümü okunamadı; doğrudan kütüphane senkronu denenecek:', e.message);
    }
    const serverChanged = !!server && server.key !== localServerKey;
    if (have && ver === KUTUPHANE_VER && !force && !serverChanged) return;
    try {
      const rows = await API.selectPaged('madde_kutuphanesi', 'select=*&aktif=eq.true&order=sira_no.asc,madde_id.asc');
      const temiz = rows
        .filter(r => r.madde_id !== 'MAD-1010')
        .map(avesFizikselBolumUygula);
      const ids = temiz.map(r => r.madde_id);
      if (temiz.length < 900 || ids.some(id => !id) || new Set(ids).size !== ids.length) {
        throw new Error(`Kütüphane bütünlük kontrolü başarısız (${temiz.length} kayıt)`);
      }
      const contentHash = await sha256Hex(JSON.stringify(temiz));
      await DB.replaceAllWithMeta('kutuphane', temiz, {
        kutuphane_ok: Date.now(),
        kutuphane_ver: KUTUPHANE_VER,
        kutuphane_manifest: {
          count: temiz.length,
          content_hash: contentHash,
          verified_at: new Date().toISOString(),
          server_revision_key: server ? server.key : null,
        },
        ...(server ? { kutuphane_sunucu_surumleri: server.key } : {}),
      });
    } catch (e) {
      if (!have) throw e;
      console.warn('Kütüphane yenilenemedi; cihazdaki son başarılı kopya kullanılıyor:', e.message);
    }
  }

  const kuyruktakiSatirlar = (kuyruk, table) => {
    const map = new Map();
    for (const item of kuyruk) {
      if (item.table !== table || item.op === 'delete') continue;
      for (const row of (item.rows || [])) if (row && row.id) map.set(row.id, row);
    }
    return map;
  };

  // Sunucudan gelen satır, ancak cihazdaki satır çekme boyunca değişmediyse ve gönderilmeyi beklemiyorsa yazılır.
  // Sunucunun eksik/boş yanıtı açık bir silme bildirimi değildir: yerel kayıt korunur.
  async function sunucudanAl(store, table, indexName, indexValue, getir, silinen = []) {
    const oku = () => indexName ? DB.allByIndex(store, indexName, indexValue) : DB.all(store);
    const once = new Map((await oku()).map(r => [r.id, stableStringify(r)]));
    const onceBekleyen = kuyruktakiSatirlar(await DB.outboxAll(), table);
    const rows = await getir();
    await DB.merge(store, indexName, indexValue, (yerel, kuyruk) => {
      const bekleyen = kuyruktakiSatirlar(kuyruk, table);
      const merged = new Map(rows.filter(r => !silinen.includes(r.id)).map(r => [r.id, r]));
      for (const row of yerel) {
        if (silinen.includes(row.id)) continue;
        const degisti = once.get(row.id) !== stableStringify(row) || onceBekleyen.has(row.id);
        if (degisti || !merged.has(row.id)) merged.set(row.id, row);
      }
      for (const [id, row] of bekleyen) {
        if (!indexName || row.denetim_id === indexValue) merged.set(id, row);
      }
      return [...merged.values()];
    });
  }

  async function pullDenetimler() {
    await sunucudanAl('denetimler', 'denetimler', null, null,
      () => API.selectPaged('denetimler', 'select=*&order=created_at.desc'),
      (await DB.kvGet('deleted_ids')) || []);
  }

  async function pullSaha(denetimId) {
    if (await AVES_DEMO.mu(denetimId)) return; // demo kayıt sunucuda yoktur; yerel kopya korunur
    // Checklist satırı ürün kararı gereği silinmez; eksik sayfa cihazdaki snapshot'ı silemez.
    await sunucudanAl('saha', 'saha_kontrol', 'byDenetim', denetimId,
      () => API.selectPaged('saha_kontrol', `select=*&denetim_id=eq.${denetimId}&order=sira_no.asc,madde_id.asc`));
  }

  async function pullGecmis(denetimId) {
    if (await AVES_DEMO.mu(denetimId)) return;
    const rows = await API.selectPaged(
      'denetim_degisim_gecmisi',
      `select=*&denetim_id=eq.${denetimId}&order=created_at.desc`
    );
    const localRows = await DB.allByIndex('gecmis', 'byDenetim', denetimId);
    const pending = await pendingRows('denetim_degisim_gecmisi');
    const merged = new Map(localRows.map(row => [row.id, row]));
    for (const row of rows) merged.set(row.id, row);
    for (const [id,row] of pending) if (row.denetim_id === denetimId) merged.set(id,row);
    await DB.replaceByIndex('gecmis', 'byDenetim', denetimId, [...merged.values()]);
  }

  // Yöneticinin sildiği denetim telefondan kendiliğinden kalkar. Gönderimden ÖNCE çalışır: silinmiş kaydın
  // bekleyen işi ya sunucuda reddedilip eşitlemeyi kilitler ya da (yönetimde) kaydı geri getirir.
  // Yalnız sunucunun "silindi" dediği kayıt kaldırılır; yedekten bilerek geri yüklenen kayda dokunulmaz.
  async function silinenleriKaldir(adaylar) {
    try {
      const idler = [];
      for (const id of new Set(adaylar)) if (id && !await AVES_DEMO.mu(id)) idler.push(id);
      if (!idler.length) return;
      const varOlan = new Set();
      for (let i = 0; i < idler.length; i += 100) {
        const dilim = idler.slice(i, i + 100).map(encodeURIComponent).join(',');
        for (const r of await API.select('denetimler', `select=id&id=in.(${dilim})`)) varOlan.add(r.id);
      }
      // Geri yüklenen kayıt yedeklendiyse muafiyeti biter: yeniden silinirse o da kalkar.
      const muaf = (await DB.kvGet('geri_yuklenen_ids')) || [];
      const bekleyenMuaf = muaf.filter(x => !varOlan.has(x));
      if (bekleyenMuaf.length !== muaf.length) await DB.kvSet('geri_yuklenen_ids', bekleyenMuaf);
      // Sunucu silinmiş kaydı yalnız yönetime yeniden yazdırır; başkasında muafiyet kaydı sonsuza dek takardı.
      const korunan = new Set(!Profile.email || Profile.canSeeAllInspections ? bekleyenMuaf : []);
      for (const id of idler.filter(x => !varOlan.has(x) && !korunan.has(x))) {
        if (await API.rpc('aves_silinmis_mi', { p_id: id }) !== true) continue;
        const acik = UI.currentDenetimId === id;
        // Açık ekrandaki yazmalar silmeden önce biter; sonra kalırsa "kayıt yok" hatasıyla ekrandan çıkılamaz.
        if (acik) {
          try { await flushEditorWrites(); }
          catch (error) { console.warn('Silinen denetimde son yazı kaydedilemedi', error.message); }
        }
        await yerelKaydiBirak(id);
        if (acik) { activeFr65Flush = null; toast('Bu denetim silindi'); await showList(); }
      }
    } catch (error) { console.warn('Silinen denetimler denetlenemedi', error.message); }
  }

  async function full() {
    if (running || !navigator.onLine || !API.loggedIn) { await updatePill(); return false; }
    running = true;
    let completed = false;
    try {
      await silinenleriKaldir((await DB.all('denetimler')).map(d => d.id));
      const sent = await pushOutbox();
      // PDF, bağlı denetim sunucuya gittikten SONRA gönderilir (depo/tablo kuralı denetimin var olmasını ister).
      if (window.AVES_TEKNIK_PDF) {
        try { await window.AVES_TEKNIK_PDF.pushPending(); }
        catch (error) { console.warn('Teknik PDF aktarımı sürecek; cihazdaki dosya korundu', error); }
      }
      await fotoGonder();
      if (!sent) return false; // yerel değişiklik sunucuya gitmediyse PULL ile üzerine yazma
      await pullKutuphane();
      await pullDenetimler();
      if (typeof erisimBilgisiniYenile === 'function') await erisimBilgisiniYenile();
      if (UI.currentDenetimId) {
        await pullSaha(UI.currentDenetimId);
        await pullGecmis(UI.currentDenetimId);
      }
      completed = true;
      // Açık denetim varsa sunucu kopyası yerelle karşılaştırılır (en iyi çaba; "doğrulandı" kanıtı).
      if (UI.currentDenetimId && (await DB.outboxCount()) === 0) await dogrula(UI.currentDenetimId).catch(error => console.warn('Yedek doğrulaması yapılamadı', error.message));
    } catch (e) {
      console.warn('Senkron hatası:', e.message);
    } finally {
      running = false;
      await updatePill();
      if (UI.refresh && UI.canRefreshSafely()) UI.refresh();
    }
    return completed;
  }

  const escSync = (s) => (s ?? '').toString().replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  const BEKLEYEN_DURUMLAR = ['pending', 'retry', 'sending'];
  // Bir denetimin outbox özeti — 4 yerde kopyalanmış filtre bloğunun tek kaynağı.
  function outboxOzeti(items) {
    const cakisma = items.filter(it => it.sync_status === 'conflict').length;
    const yetki = items.filter(it => it.sync_status === 'forbidden').length;
    const reddedilen = items.filter(it => it.sync_status === 'rejected').length;
    const korunan = cakisma + yetki + reddedilen;
    const bekleyen = items.length - korunan;
    const sonHata = items.map(it => it.last_error_message).filter(Boolean).slice(-1)[0] || '';
    return { toplam: items.length, cakisma, yetki, reddedilen, korunan, bekleyen, sonHata };
  }
  async function denetimSyncOzeti(denetimId) {
    const items = (await DB.outboxAll()).filter(it => it.inspection_id === denetimId);
    return { items, ...outboxOzeti(items) };
  }

  // Çakışan bir denetimi kullanıcının seçimiyle çözer. 'cihaz': bu cihazda değiştirilen alanlar sunucudaki güncel
  // kaydın üstüne işlenir, dokunulmayan alanlar sunucudan alınır. 'sunucu': cihazdaki bekleyen değişiklik bırakılır
  // (çağıran önce yedek indirir).
  const SAYISAL_ALANLAR = ['beyan_yuku_kg', 'kapasite_kisi', 'beyan_hizi_ms', 'durak_sayisi', 'bina_asansor_sayisi',
    'asansor_seri_no', 'denetim_adresi', 'asansor_kimlik_no', 'dosya_no'];
  const TASINMAYAN_ALAN = /^(id|updated_at|created_at|son_degistiren_|denetim_form_kayitlari|teknik_dosya_kayitlari|denetim_durumu|saha_tamamlandi_at|gozden_gecirme_at|calisma_tamamlandi_at|butunluk_|ilk_tamamlanma_at|duzeltme_)/;

  // Yalnız çakışan kayıt (denetim bilgisi ya da madde) bırakılır; çakışmayan cevaplar kuyrukta kalır.
  // Bırakılan değişikliklerin geçmiş satırları da gönderilmez. Denetim bilgisi bırakıldıysa true döner.
  async function cakisaniBirak(denetimId, kalemler) {
    const denetim = kalemler.some(i => i.table === 'denetimler' && i.sync_status === 'conflict');
    const maddeler = new Set(kalemler.filter(i => i.table === 'saha_kontrol' && i.sync_status === 'conflict')
      .flatMap(i => (i.rows || []).map(r => r.id)));
    const gecmisIdler = new Set();
    for (const item of kalemler) {
      const kalan = item.table === 'denetimler'
        ? (denetim ? [] : item.rows)
        : (item.rows || []).filter(r => !maddeler.has(r.id));
      if (kalan.length === (item.rows || []).length) continue;
      if (kalan.length) { item.rows = kalan; await DB.outboxPut(item); continue; }
      (item.history_event_ids || []).forEach(id => gecmisIdler.add(id));
      await DB.outboxDel(item.seq);
    }
    if (!gecmisIdler.size) return denetim;
    for (const item of await DB.outboxAll()) {
      if (item.inspection_id !== denetimId || item.table !== 'denetim_degisim_gecmisi') continue;
      const kalan = (item.rows || []).filter(r => !gecmisIdler.has(r.id));
      if (kalan.length === (item.rows || []).length) continue;
      if (kalan.length) { item.rows = kalan; await DB.outboxPut(item); }
      else await DB.outboxDel(item.seq);
    }
    return denetim;
  }

  async function cakismayiCoz(denetimId, secim) {
    const kalemler = (await DB.outboxAll()).filter(i => i.inspection_id === denetimId &&
      ['denetimler', 'saha_kontrol'].includes(i.table) && i.op !== 'delete').sort((a, b) => a.seq - b.seq);
    const enc = encodeURIComponent(denetimId);
    const sunucu = (await API.select('denetimler', `select=*&id=eq.${enc}&limit=1`))[0];
    const yerel = await DB.get('denetimler', denetimId);
    const kosullu = kalemler.filter(i => i.conditional_update);
    let durumBirakildi = false;

    if (secim === 'sunucu') {
      if (!sunucu) throw new Error('Kayıt yedekte bulunamadı; yazdıklarınız duruyor');
      if (await cakisaniBirak(denetimId, kalemler)) await DB.put('denetimler', sunucu);
      await pullSaha(denetimId);
    } else if (kosullu.length && sunucu && yerel) {
      // Temel: ilk bekleyen değişiklikten önce cihazın gördüğü değerler.
      const gecmis = await DB.allByIndex('gecmis', 'byDenetim', denetimId);
      const ilk = kosullu.find(i => i.history_event_ids?.length);
      const temel = gecmis.find(e => ilk?.history_event_ids.includes(e.id))?.onceki_deger;
      const degerler = kayit => kayit?.denetim_form_kayitlari?.forms?.FR65?.values || {};
      const taban = degerler(temel), benim = degerler(yerel), birlesik = { ...degerler(sunucu) };
      // Boş bırakılmış alt alanlar (not, teknik değer…) değişiklik sayılmaz: aksi halde dokunulmayan değer ezilir.
      const sade = v => {
        const dolu = Object.entries(v || {}).filter(([, x]) => x !== '' && x != null && x !== false);
        return dolu.length ? stableStringify(Object.fromEntries(dolu)) : '';
      };
      for (const [alan, deger] of Object.entries(benim)) {
        if (!temel || sade(deger) !== sade(taban[alan])) birlesik[alan] = deger;
      }
      const form = yerel.denetim_form_kayitlari;
      const kayit = AVES_FR65_SAHA_TOOLS.mergeCapture(sunucu.denetim_form_kayitlari,
        { ...form, forms: { ...form.forms, FR65: { ...form.forms.FR65, values: birlesik } } });
      const satir = { ...sunucu, denetim_form_kayitlari: kayit,
        teknik_dosya_kayitlari: AVES_FR65_SAHA_TOOLS.mergeTechnicalRecord(sunucu.teknik_dosya_kayitlari, yerel.teknik_dosya_kayitlari, kayit),
        updated_at: new Date().toISOString() };
      const alanlar = ['denetim_form_kayitlari', 'teknik_dosya_kayitlari', 'updated_at'];
      const gonderilenAlanlar = new Set(kosullu.flatMap(i => i.conditional_update.fields || []));
      for (const alan of SAYISAL_ALANLAR) {
        if (gonderilenAlanlar.has(alan) && yerel[alan] != null && yerel[alan] !== '') { satir[alan] = yerel[alan]; alanlar.push(alan); }
      }
      durumBirakildi = (yerel.denetim_durumu || '') !== (sunucu.denetim_durumu || '');
      // Koşulsuz bekleyen kayıtlardaki diğer alanlar (devir notu, adres, takip ataması…): bu cihazda değiştirildiği
      // geçmişten bilinen ya da sunucuda boş olan alanlar taşınır. Kapanış durumu taşınmaz (yeniden verilir).
      const kosulsuz = kalemler.filter(i => i.table === 'denetimler' && !i.conditional_update);
      const degisen = new Set(gecmis.filter(e => kosulsuz.some(i => i.history_event_ids?.includes(e.id)))
        .flatMap(e => Object.keys(e.yeni_deger || {}).filter(a => stableStringify(e.yeni_deger[a]) !== stableStringify(e.onceki_deger?.[a] ?? null))));
      const ek = {};
      for (const [alan, deger] of kosulsuz.flatMap(i => i.rows || []).flatMap(r => Object.entries(r))) {
        if (TASINMAYAN_ALAN.test(alan) || deger == null || deger === '') continue;
        if (degisen.has(alan) || sunucu[alan] == null || sunucu[alan] === '') ek[alan] = deger;
      }
      // Önce yeni işlem yazılır, sonra eskiler silinir: yarıda kalırsa hiçbir giriş kaybolmaz.
      // Geçmişteki "önceki değer" sunucudaki kayıttır; yeni bir çakışmada karşılaştırma ona göre yapılır.
      await localWrite('denetimler', satir, 'denetimler', { onceki: sunucu, conditional_update: { expected_updated_at: sunucu.updated_at, fields: alanlar } });
      if (Object.keys(ek).length) await localWrite('denetimler', { ...satir, ...ek }, 'denetimler', { onceki: satir });
      for (const item of kalemler) await DB.outboxDel(item.seq);
    } else {
      for (const item of kalemler) {
        if (item.sync_status !== 'conflict') continue;
        item.sync_status = 'retry';
        item.last_error_code = null;
        item.last_error_message = null;
        await DB.outboxPut(item);
      }
    }
    if (!(await DB.outboxAll()).some(i => i.sync_status === 'conflict') && (await DB.kvGet('sync_warning'))?.kind === 'conflict') {
      await DB.kvDel('sync_warning');
    }
    await updatePill();
    return { durumBirakildi };
  }

  // Telefon devralınırken: diğer telefonda daha sonra verilmiş bir cevabın üzerine sessizce yazılmaz.
  async function devralmaCakismalariniAyir() {
    const alanlar = ['durum', 'aciklama', 'olcum_degerleri', 'bulgu_secenegi', 'diger_bulgu'];
    const kalemler = (await DB.outboxAll()).filter(i => i.table === 'saha_kontrol' && i.op !== 'delete' &&
      (!i.sync_status || BEKLEYEN_DURUMLAR.includes(i.sync_status)));
    // Aynı madde sonradan yeniden yanıtlandıysa eski cevap düşer; yoksa sonradan yeninin üzerine yazabilir.
    const gorulen = new Set();
    for (const item of [...kalemler].reverse()) {
      const kalan = (item.rows || []).filter(r => !gorulen.has(r.id));
      (item.rows || []).forEach(r => gorulen.add(r.id));
      if (kalan.length === (item.rows || []).length) continue;
      item.rows = kalan;
      if (kalan.length) await DB.outboxPut(item);
      else await DB.outboxDel(item.seq);
    }
    const sunucular = new Map();
    let n = 0;
    for (const item of kalemler.filter(i => i.rows?.length)) {
      if (!sunucular.has(item.inspection_id)) {
        const rows = await API.selectPaged('saha_kontrol',
          `select=id,${alanlar.join(',')},updated_at&denetim_id=eq.${encodeURIComponent(item.inspection_id)}&order=id.asc`);
        sunucular.set(item.inspection_id, new Map(rows.map(r => [r.id, r])));
      }
      const yazildi = Date.parse(item.created_at || '') || 0;
      const eskiKaldi = (item.rows || []).some(row => {
        const uzak = sunucular.get(item.inspection_id).get(row.id);
        return uzak && (Date.parse(uzak.updated_at || '') || 0) > yazildi &&
          alanlar.some(a => stableStringify(row[a] ?? null) !== stableStringify(uzak[a] ?? null));
      });
      if (!eskiKaldi) continue;
      item.sync_status = 'conflict';
      item.last_error_code = 409;
      item.last_error_message = 'Bu cevap diğer telefonda daha sonra değiştirilmiş.';
      await DB.outboxPut(item);
      n++;
    }
    if (n) await DB.kvSet('sync_warning', { kind: 'conflict', ts: Date.now(),
      message: 'Bazı cevaplar diğer telefonda daha sonra değiştirilmiş. Hangisinin kalacağını seçin.' });
    return n;
  }

  // Senkron Merkezi — tüm denetimlerin bekleyen/hata/çakışma durumu tek panelde,
  // güvenli yeniden deneme ile. Kalıcı `sync_warning` kilidini de buradan kırılır.
  //
  // KRİTİK: yalnız 403 (yetki) kalemleri kullanıcı isteğiyle yeniden gönderilir.
  // 409 (çakışma) kalemleri körlemesine gönderilmez — sunucudaki değişikliği
  // ezebilir; karşılaştırma akışı (yol haritası 4d) gelene kadar korunur.
  // Cihazda gönderilmeyi bekleyen fotoğraflar (fotograflar store, blob'lu).
  async function bekleyenFotoSayisi() {
    return [...(await bekleyenFotoOzeti()).values()].reduce((a, b) => a + b, 0);
  }

  async function bekleyenFotoOzeti() {
    const map = new Map();
    for (const f of await DB.all('fotograflar')) {
      if (f.sync_status !== 'pending' || !f.blob || await AVES_DEMO.mu(f.denetim_id)) continue;
      map.set(f.denetim_id, (map.get(f.denetim_id) || 0) + 1);
    }
    return map;
  }

  async function bekleyenTeknikPdfOzeti() {
    const map = new Map();
    if (!window.AVES_TEKNIK_PDF) return map;
    for (const item of await DB.all('teknik_pdf')) {
      if (!['pending', 'metadata_pending', 'delete_pending', 'conflict'].includes(item.sync_status)) continue;
      if (item.sync_status === 'pending' && !item.blob) continue;
      if (await AVES_DEMO.mu(item.denetim_id)) continue;
      const summary = map.get(item.denetim_id) || { total: 0, conflict: 0 };
      summary.total++;
      if (item.sync_status === 'conflict') summary.conflict++;
      map.set(item.denetim_id, summary);
    }
    return map;
  }

  // Eşitleme sonrası kullanıcıya söylenen sonuç: yalnız tamamlandığında “tamamlandı” denir; kalan kuyruk, fotoğraf ve PDF sayılır.
  async function sonucMesaji(ok) {
    const korunan = await korunanKalemler();
    if (korunan.length) return `${korunan.length} kayıt hâlâ yedeklenemedi`;
    const kalanIslem = await DB.outboxCount();
    const kalanFoto = [...(await bekleyenFotoOzeti()).values()].reduce((a, b) => a + b, 0);
    const kalanPdf = [...(await bekleyenTeknikPdfOzeti()).values()].reduce((a, b) => a + b.total, 0);
    const parcalar = [kalanIslem && `${kalanIslem} işlem`, kalanFoto && `${kalanFoto} fotoğraf`, kalanPdf && `${kalanPdf} teknik PDF`].filter(Boolean);
    if (parcalar.length) return `${parcalar.join(' · ')} yedeklenemedi; duruyor, yeniden denenecek`;
    return ok ? 'Senkron tamamlandı' : 'Bazı kayıtlar yedeklenemedi; yeniden denenecek';
  }

  // Sunucunun JSON hata gövdesinden okunur sebep (ör. kısıt adı); bulunamazsa ham metin.
  function redSebebi(items) {
    const metin = (items.find(it => it.last_error_message && !/^Bağlı denetim/.test(it.last_error_message)) || {}).last_error_message || '';
    const m = metin.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    return (m ? m[1].replace(/\\"/g, '"') : metin).replace(/^AVES_\w+:\s*/, '').slice(0, 200);
  }

  // Sunucuda hiç bulunmayan kayıtlar. Yöneticiye kapalı (başkasının bitmemiş) denetim satır olarak okunamaz;
  // bu yüzden liste işlevine de bakılır. Sorgu başarısızsa hata fırlar ve hiçbir şey silinemez.
  async function sunucudaOlmayanlar(idler) {
    const satirlar = await API.select('denetimler', `select=id&id=in.(${idler.map(encodeURIComponent).join(',')})`);
    const gizli = await API.rpc('aves_devam_eden_denetimler', {});
    const var_ = new Set([...satirlar, ...(gizli || [])].map(r => r.id));
    return idler.filter(id => !var_.has(id));
  }

  // Cihazdan silinebilecekler: bütün işlemleri takılı (bekleyen işi olmayan), takip zinciri olmayan ve sunucuda bulunmayan kayıtlar.
  async function silinebilirler(idler) {
    const kuyruk = await DB.outboxAll();
    const denetimler = await DB.all('denetimler');
    const aday = idler.filter(id => {
      const kalemler = kuyruk.filter(i => i.inspection_id === id);
      return kalemler.length && kalemler.every(i => KORUNAN_DURUMLAR.includes(i.sync_status)) &&
        !denetimler.some(d => d.id !== id && (d.takip_onceki_denetim_id === id || d.takip_ana_denetim_id === id));
    });
    return aday.length ? sunucudaOlmayanlar(aday) : [];
  }

  async function yerelKaydiBirak(id) {
    for (const e of await DB.allByIndex('gecmis', 'byDenetim', id)) await DB.del('gecmis', e.id);
    await DB.deleteInspectionLocal(id);
    const kuyruk = await DB.outboxAll();
    for (const item of kuyruk) if (item.inspection_id === id) await DB.outboxDel(item.seq);
    if (!kuyruk.some(i => i.inspection_id !== id && KORUNAN_DURUMLAR.includes(i.sync_status))) await DB.kvDel('sync_warning');
  }

  // Sunucuda olmayan ve takılan kayıtlara "yedek al ve bu cihazdan sil" düğmesi (yalnız yönetici).
  async function yerelSilmeSecenegi(ov, items, adOf) {
    if (!Profile.canManage || !navigator.onLine) return;
    const takili = [...new Set(items.filter(i => KORUNAN_DURUMLAR.includes(i.sync_status)).map(i => i.inspection_id).filter(Boolean))];
    if (!takili.length) return;
    let yoklar;
    try { yoklar = await silinebilirler(takili); }
    catch (error) { console.warn('Sunucuda olmayan kayıtlar denetlenemedi', error.message); return; }
    if (!yoklar.length || !ov.isConnected) return;
    const liste = document.createElement('div');
    liste.className = 'sync-review-list';
    liste.innerHTML = yoklar.map(id => `<div class="sync-review-row is-conflict"><b>${escSync(adOf(id))}</b>` +
      '<small>Bu kayıt yedeklenmedi.</small>' +
      `<button class="btn btn-ghost" data-yerel-sil="${escSync(id)}">Yedek al ve sil</button></div>`).join('');
    ov.querySelector('.print-actions').before(liste);
    liste.querySelectorAll('[data-yerel-sil]').forEach(btn => { btn.onclick = async () => {
      const id = btn.dataset.yerelSil;
      if (!navigator.onLine) { toast('Çevrimdışısınız — bağlantı gelince yeniden deneyin'); return; }
      if (!confirm(`"${adOf(id)}" yedeklenmedi. Önce yedek dosyası indirilecek, sonra KALICI olarak silinecek. Devam edilsin mi?`)) return;
      btn.disabled = true;
      try {
        // Açık ekrandaki yazmalar önce tamamlanır; silinen kayıt sonradan geri yazılmasın.
        if (UI.currentDenetimId === id) await flushEditorWrites();
        // Sunucu denetimi yedekten sonra: paylaşım sayfası dokunuştan hemen sonra açılabilsin.
        if (!await yedekAlVeOnayla(id, 'kayıt KALICI olarak silinir.')) { btn.disabled = false; return; }
        if (!(await silinebilirler([id])).length) throw new Error('Kayıt yedekte bulundu ya da bekleyen işlemi var; silinmedi');
        await yerelKaydiBirak(id);
        ov.remove();
        toast('Kayıt silindi');
        await updatePill();
        if (UI.currentDenetimId === id || currentView === 'list') await showList();
      } catch (error) {
        console.warn('Cihazdaki kayıt silinemedi', error.message);
        toast(error.message || 'Silinemedi; kayıt duruyor');
        btn.disabled = false;
      }
    }; });
  }

  async function syncCenter() {
    const items = await DB.outboxAll();
    const warning = await DB.kvGet('sync_warning');
    const fotoByDenetim = await bekleyenFotoOzeti();
    const pdfByDenetim = await bekleyenTeknikPdfOzeti();
    const fotoToplam = [...fotoByDenetim.values()].reduce((a, b) => a + b, 0);
    const pdfToplam = [...pdfByDenetim.values()].reduce((a, b) => a + b.total, 0);
    if (!items.length && !fotoToplam && !pdfToplam && !warning) { toast('Bekleyen senkron işlemi yok'); return; }
    if (!items.length && !fotoToplam && !pdfToplam && warning) {
      await DB.kvDel('sync_warning');
      await updatePill();
      toast('Senkron uyarısı temizlendi');
      return;
    }

    const denetimler = await DB.all('denetimler');
    const adOf = (id) => {
      const d = denetimler.find(x => x.id === id);
      return d ? `${d.musteri_unvani || 'Firma bilgisi yok'} · ${d.asansor_seri_no || '-'}` : 'Bilinmeyen denetim';
    };
    const grup = new Map();
    for (const it of items) {
      const key = it.inspection_id || 'yok';
      if (!grup.has(key)) grup.set(key, []);
      grup.get(key).push(it);
    }
    const tumIdler = new Set([...grup.keys(), ...fotoByDenetim.keys(), ...pdfByDenetim.keys()]);
    const satirlar = [...tumIdler]
      .map(id => [id, outboxOzeti(grup.get(id) || []), fotoByDenetim.get(id) || 0, pdfByDenetim.get(id) || { total: 0, conflict: 0 }])
      .sort((a, b) => (b[1].korunan + b[3].conflict - a[1].korunan - a[3].conflict) || ((b[1].toplam + b[2] + b[3].total) - (a[1].toplam + a[2] + a[3].total)))
      .map(([id, o, foto, pdf]) => {
        const parts = [];
        if (o.bekleyen) parts.push(`${o.bekleyen} kayıt yedeklenmedi`);
        if (foto) parts.push(`${foto} fotoğraf`);
        if (pdf.total) parts.push(`${pdf.total} teknik PDF${pdf.conflict ? ` · ${pdf.conflict} çakışma` : ''}`);
        if (o.yetki) parts.push(`${o.yetki} kayıt için yetki yok`);
        if (o.cakisma) parts.push(`${o.cakisma} kayıt iki yerden değişti`);
        if (o.reddedilen) parts.push(`${o.reddedilen} kayıt yedeklenemedi`);
        return `<div class="sync-review-row ${o.cakisma || o.reddedilen || pdf.conflict ? 'is-conflict' : ''}"><b>${escSync(adOf(id))}</b>` +
          `<small>${parts.join(' · ') || 'henüz yedeklenmedi'}</small></div>`;
      }).join('');

    const reddedilenKalemler = items.filter(it => it.sync_status === 'rejected');
    const reddedilenIdler = [...new Set(reddedilenKalemler.map(it => it.inspection_id).filter(Boolean))];
    const mdHatali = id => reddedilenKalemler.some(it => it.inspection_id === id && /makine_dairesi/.test(it.last_error_message || ''));
    const reddedilenHtml = reddedilenIdler.length ? `<div class="sync-review-list">${reddedilenIdler.map(id => {
      const d = denetimler.find(x => x.id === id);
      const md = mdHatali(id);
      return `<div class="sync-review-row is-conflict" data-sync-rej="${escSync(id)}"><b>${escSync(adOf(id))}</b>` +
        `<small>Yedeklenemedi: ${md ? `Makine dairesi tipi (MR/MRL) ${d && d.makine_dairesi_tipi ? 'geçersiz' : 'eksik'}` : escSync(redSebebi(reddedilenKalemler.filter(it => it.inspection_id === id)) || 'kayıt doğrulaması başarısız')}. Kayıt duruyor.${md ? '' : ' Sebebi yöneticinize iletip tanılama bilgisini paylaşın.'}</small>` +
        `${md ? '<select data-sync-md aria-label="Makine dairesi tipi"><option value="">Makine dairesi seçin…</option><option value="MR">MR</option><option value="MRL">MRL</option></select> ' : ''}` +
        `<button class="btn btn-ghost" data-sync-duzelt="${escSync(id)}">${md ? 'Düzelt ve gönder' : 'Yeniden dene'}</button></div>`;
    }).join('')}</div>` : '';
    const cakisanIdler = [...new Set(items.filter(it => it.sync_status === 'conflict').map(it => it.inspection_id).filter(Boolean))];
    const cakismaHtml = cakisanIdler.length ? `<div class="sync-review-list">${cakisanIdler.map(id =>
      `<div class="sync-review-row is-conflict" data-sync-cakisma="${escSync(id)}"><b>${escSync(adOf(id))}</b>` +
      '<small>Bu denetim iki yerden değiştirildi. Hangisi kalsın?</small>' +
      `<button class="btn btn-primary" data-cakisma-cihaz="${escSync(id)}">Benim yazdığım kalsın</button> ` +
      `<button class="btn btn-ghost" data-cakisma-sunucu="${escSync(id)}">Diğeri kalsın</button></div>`).join('')}</div>` : '';
    const yetkiKalemleri = items.filter(it => it.sync_status === 'forbidden');
    const cakismaVar = items.some(it => it.sync_status === 'conflict');

    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `<div class="modal">
      <button class="close" aria-label="Kapat">×</button>
      <h3>Senkron Merkezi</h3>
      <div class="photo-help">${warning ? escSync(warning.message) + ' ' : ''}Yazdıklarınız duruyor. İnternet varken kayıtlar, fotoğraflar ve PDF dosyaları kendiliğinden yedeklenir.</div>
      <div class="sync-review-list">${satirlar}</div>
      ${reddedilenHtml}
      ${cakismaHtml}
      <div class="print-actions">
        <button class="btn btn-primary" id="syncCenterNow">Şimdi senkronize et</button>
        ${yetkiKalemleri.length ? '<button class="btn btn-ghost" id="syncRetryForbidden">Yetki kayıtlarını yeniden dene</button>' : ''}
        <button class="btn btn-ghost" id="syncTanilama">Tanılama bilgisini paylaş</button>
        <button class="btn btn-ghost" id="syncReviewClose">Kapat</button>
      </div>
      ${cakismaVar ? '<p class="photo-help" style="margin-top:10px">Siz seçmeden hiçbiri değiştirilmez. “Benim yazdığım kalsın” yalnız sizin değiştirdiğiniz alanları yazar.</p>' : ''}
    </div>`;
    document.body.appendChild(ov);
    const close = () => ov.remove();
    yerelSilmeSecenegi(ov, items, adOf);
    ov.querySelector('.close').onclick = close;
    ov.querySelector('#syncReviewClose').onclick = close;
    ov.querySelector('#syncTanilama').onclick = () => { if (typeof UI !== 'undefined' && UI.tanilamaPaylas) UI.tanilamaPaylas(); };
    ov.onclick = e => { if (e.target === ov) close(); };

    ov.querySelector('#syncCenterNow').onclick = async () => {
      if (!navigator.onLine) { toast('Çevrimdışısınız — bağlantı gelince otomatik gönderilir'); return; }
      close();
      toast('Senkronize ediliyor…');
      const ok = await full();
      if (typeof UI !== 'undefined' && UI.bekleyenFotograflariYukle) {
        try { await UI.bekleyenFotograflariYukle(); } catch (e) { console.warn('Fotoğraf gönderimi sürdü', e); }
      }
      toast(await sonucMesaji(ok));
      await updatePill();
    };

    ov.querySelectorAll('[data-sync-duzelt]').forEach(btn => { btn.onclick = async () => {
      if (!navigator.onLine) { toast('Çevrimdışısınız — bağlantı gelince yeniden deneyin'); return; }
      const id = btn.dataset.syncDuzelt;
      const secim = btn.closest('[data-sync-rej]').querySelector('[data-sync-md]');
      if (secim && !['MR', 'MRL'].includes(secim.value)) { toast('Makine dairesi tipini (MR/MRL) seçin'); return; }
      btn.disabled = true;
      try { await reddedileniDuzelt(id, secim ? secim.value : null); }
      catch (error) { toast(error.message); btn.disabled = false; return; }
      close();
      toast('Senkronize ediliyor…');
      const ok = await full();
      toast(await sonucMesaji(ok));
      await updatePill();
    }; });

    ov.querySelectorAll('[data-cakisma-cihaz], [data-cakisma-sunucu]').forEach(btn => { btn.onclick = async () => {
      if (!navigator.onLine) { toast('Çevrimdışısınız — bağlantı gelince yeniden deneyin'); return; }
      const secim = btn.dataset.cakismaCihaz ? 'cihaz' : 'sunucu';
      const id = btn.dataset.cakismaCihaz || btn.dataset.cakismaSunucu;
      if (!confirm(secim === 'cihaz'
        ? 'Sizin değiştirdiğiniz alanlar geçerli olacak. Devam edilsin mi?'
        : 'Sizin yedeklenmemiş değişikliğiniz bırakılacak; önce yedek dosyası indirilecek. Devam edilsin mi?')) return;
      btn.disabled = true;
      try {
        if (secim === 'sunucu' && !await yedekAlVeOnayla(id, 'sizin değişikliğiniz bırakılır.')) { btn.disabled = false; return; }
        const { durumBirakildi } = await cakismayiCoz(id, secim);
        close();
        const ok = await full();
        toast(durumBirakildi ? 'Veriler birleştirildi. Tamamlandı işaretini yeniden verin.' : await sonucMesaji(ok), 6000);
        if (UI.currentDenetimId === id) await renderDenetim();
      } catch (error) {
        console.warn('Çakışma çözülemedi', error.message);
        toast(error.message || 'İşlem yapılamadı; yazdıklarınız duruyor');
        btn.disabled = false;
      }
    }; });

    const btnRetry = ov.querySelector('#syncRetryForbidden');
    if (btnRetry) btnRetry.onclick = async () => {
      if (!navigator.onLine) { toast('Çevrimdışısınız — bağlantı gelince yeniden deneyin'); return; }
      btnRetry.disabled = true; btnRetry.textContent = 'Deneniyor…';
      for (const it of yetkiKalemleri) {
        it.sync_status = 'retry';
        it.last_error_code = null;
        it.last_error_message = null;
        await DB.outboxPut(it);
      }
      const kalanCakisma = (await DB.outboxAll()).filter(x => x.sync_status === 'conflict');
      if (kalanCakisma.length) {
        await DB.kvSet('sync_warning', {
          kind: 'conflict',
          message: 'Bir veya daha fazla kayıt iki yerden değiştirilmiş olabilir. Cevabınız silinmedi; çakışma incelemesi gerekiyor.',
          ts: Date.now(),
        });
      } else {
        await DB.kvDel('sync_warning');
      }
      close();
      toast('Senkronize ediliyor…');
      const ok = await full();
      toast(await sonucMesaji(ok));
      await updatePill();
    };
  }

  // Geriye uyumluluk: dış çağrılar ve pill "uyarı" yolu Senkron Merkezi'ne yönlendirilir.
  async function reviewWarning() { await syncCenter(); }

  async function manual() {
    const warning = await DB.kvGet('sync_warning');
    const outboxVar = (await DB.outboxCount()) > 0;
    // Fotoğraf taraması blob'ları yüklediği için ağırdır; yalnız hızlı-senkron
    // yolundan önce (uyarı/outbox yokken) bir kez bakılır.
    const fotoVar = !warning && !outboxVar && (await bekleyenFotoOzeti()).size > 0;
    const pdfVar = !warning && !outboxVar && !fotoVar && (await bekleyenTeknikPdfOzeti()).size > 0;
    if (warning || outboxVar || fotoVar || pdfVar) { await syncCenter(); return; }
    if (!navigator.onLine) { toast('Çevrimdışısınız — bağlantı gelince otomatik senkron olur'); return; }
    toast('Senkronize ediliyor…');
    const completed = await full();
    toast(await sonucMesaji(completed));
  }

  // Cihaz senkron durumu sunucuya (en iyi çaba) bildirilir: yönetici hangi cihazın neyi gönderemediğini görür.
  // Saha cevabı veya firma bilgisi gönderilmez. Tablo yoksa/izin yoksa bu oturumda sessizce kapanır.
  let durumBildirimiKapali = false;
  let sonDurumBildirimi = { imza: null, at: 0 };
  async function durumBildir({ zorla = false } = {}) {
    if (durumBildirimiKapali || !navigator.onLine || !API.loggedIn || !Profile.email) return;
    try {
      const outbox = await DB.outboxAll();
      let { satir, imza } = AVES_CIHAZ_DURUMU.olustur({
        cihazId: await getDeviceId(), surum: APP_VERSION, cevrimici: navigator.onLine, outbox, bekleyenFotograf: 0,
      });
      const taze = Date.now() - sonDurumBildirimi.at < 15 * 60 * 1000;
      if (!zorla && imza === sonDurumBildirimi.imza && taze) return;
      // Fotoğraf sayısı blob'lu kayıtları taradığı için yalnız gerçekten bildirirken hesaplanır.
      const demoIdleri = new Set(await AVES_DEMO.idler());
      satir.bekleyen_fotograf = (await DB.all('fotograflar')).filter(f => f.sync_status === 'pending' && f.blob && !demoIdleri.has(f.denetim_id)).length;
      try { await DB.kvSet('bekleyen_foto_sayi', satir.bekleyen_fotograf); } catch { /* en iyi çaba */ }
      imza = AVES_CIHAZ_DURUMU.olustur({ cihazId: satir.cihaz_id, surum: APP_VERSION, cevrimici: true, outbox, bekleyenFotograf: satir.bekleyen_fotograf }).imza;
      await API.upsert('cihaz_senkron_durumu', [satir]);
      sonDurumBildirimi = { imza, at: Date.now() };
    } catch (error) {
      // 401 burada yok: oturum yeniden açıldığında bildirim sürmeli.
      if ([400, 403, 404].includes(error && error.status)) durumBildirimiKapali = true;
    }
  }

  function start() {
    window.addEventListener('online', full);
    window.addEventListener('offline', updatePill);
    setInterval(() => { pushOutbox().then(pdfGonder).then(fotoGonder).catch(() => {}); }, 20000);
    setInterval(() => { durumBildir(); }, 60000);
    setInterval(() => { if (typeof cihazKontrol === 'function') cihazKontrol().catch(() => {}); }, 60000);
    setInterval(() => { updatePill(); }, 30000); // bekleme süresi (ör. "12 dk") ekranda kendiliğinden güncellensin
    window.addEventListener('online', () => { durumBildir({ zorla: true }); });
    updatePill();
  }

  return { full, manual, reviewWarning, syncCenter, denetimSyncOzeti, start, updatePill, pullSaha, pullGecmis, pullKutuphane, pushOutbox, schedulePush, sunucuBolumSurumleri, durumBildir, reddedileniDuzelt, sonucMesaji, guvenceBariCiz, dogrula, tamamlamaGuvencesi, bekleyenFotoSayisi, devralmaCakismalariniAyir };
})();

