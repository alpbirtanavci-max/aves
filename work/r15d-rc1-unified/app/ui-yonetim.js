/* ============================================================
   AVES Saha Denetim — yedek, tanılama ve yönetim araçları
   Dosya indirme, yedek al/geri yükle, tanılama paylaşımı, cihaz senkron durumları.
   (Eski UI kapanışının parçasıdır: ui-durum → ui-foto → ui-yonetim → ui-kayit → ui-liste → ui-yeni →
   ui-fr65 → ui-denetim → ui-taslak → ui-form → ui-madde → ui-kapanis → ui-son; ortak global kapsam.)
   ============================================================ */
'use strict';

/* ---- FR.65 saha kaydı: bütünlük mührü, yedek, denetim özeti, kurumsal arşiv ---- */
async function fr65ButunlukOzetiHesapla(d, hedefDurum) {
  const record = AVES_DENETIM_FORM_SETI.normalize(d.denetim_form_kayitlari, d.teknik_dosya_kayitlari);
  const count = AVES_TEKNIK_DOSYA_FORM.countFr65Capture(record, d.tahrik_tipi);
  const summary = {
    surum: 1,
    tur: 'fr65_saha_v1',
    denetim_id: d.id,
    durum: hedefDurum || d.denetim_durumu || 'Devam Ediyor',
    modul: d.modul || null,
    firma: d.musteri_unvani || null,
    seri_no: d.asansor_seri_no || null,
    denetim_tarihi: d.denetim_tarihi || null,
    denetimi_yapan: d.denetimi_yapan || d.olusturan_ad || null,
    alan_sayisi: count.recorded,
    alan_toplam: count.total,
    degerler: record.forms?.FR65?.values || {},
  };
  return { summary, hash: await sha256Hex(stableStringify(summary)) };
}

async function dosyaIndir(file) {
  // iOS ana ekran uygulamasında <a download> güvenilir değil; paylaşım sayfası dosyayı Dosyalar'a kaydettirir.
  if (/iPhone|iPad|iPod/.test(navigator.userAgent || '') && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: file.name }); return; }
    catch (error) { if (error && error.name === 'AbortError') throw error; }
  }
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url; link.download = file.name;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function yedekDosyasiIndir(dosyaAdi, nesne) {
  await dosyaIndir(new File([JSON.stringify(nesne, null, 2)], dosyaAdi, { type: 'application/json' }));
}

async function blobBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let ham = '';
  for (let i = 0; i < bytes.length; i += 0x8000) ham += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(ham);
}
const base64Blob = (veri, tip) => new Blob([Uint8Array.from(atob(veri), c => c.charCodeAt(0))], { type: tip || 'image/jpeg' });

// Yedek: seçilen denetimlerin cihazdaki tüm verisi ve sunucuya henüz gitmemiş fotoğraflar.
// tumDosyalar: cihazdan silmeden önce "gönderilmiş" görünen fotoğraf ve PDF'ler de yedeğe girer.
async function yedekPaketiOlustur(idler, { tumDosyalar = false } = {}) {
  const secili = new Set(idler);
  const denetimler = (await DB.all('denetimler')).filter(item => secili.has(item.id) && denetimGorunebilirMi(item));
  const gecerli = new Set(denetimler.map(item => item.id));
  const saha = (await DB.all('saha')).filter(row => gecerli.has(row.denetim_id));
  const gecmis = (await DB.all('gecmis')).filter(row => gecerli.has(row.denetim_id));
  const bekleyen = (await DB.outboxAll()).filter(item => gecerli.has(item.inspection_id));
  const cihazFotograflari = (await DB.all('fotograflar')).filter(foto => gecerli.has(foto.denetim_id) && !foto.deleted_at);
  const fotografSayisi = cihazFotograflari.length;
  const fotograflar = [];
  for (const foto of cihazFotograflari.filter(f => (tumDosyalar || f.sync_status === 'pending') && f.blob)) {
    const { blob, ...bilgi } = foto;
    fotograflar.push({ ...bilgi, veri_base64: await blobBase64(blob) });
  }
  // Sunucuya gitmemiş teknik dosya PDF'i başka hiçbir yerde yoktur.
  const teknikPdf = [];
  for (const kayit of await DB.all('teknik_pdf')) {
    if (!gecerli.has(kayit.denetim_id) || (!tumDosyalar && kayit.sync_status === 'synced') || !kayit.blob) continue;
    const { blob, conflict_remote, ...bilgi } = kayit;
    teknikPdf.push({ ...bilgi, veri_base64: await blobBase64(blob) });
  }
  const govde = {
    format: 'aves-cihaz-yedek', surum: 1,
    ...(teknikPdf.length ? { teknik_pdf: teknikPdf } : {}),
    olusturuldu: new Date().toISOString(), uygulama: APP_VERSION,
    olusturan: Profile.email || API.email || null,
    not: 'Yalnız sunucuya henüz gönderilmemiş fotoğraflar bu yedeğe dahildir; gönderilenler sunucudadır.',
    fotograf_sayisi: fotografSayisi, fotograflar,
    denetimler, saha_kontrol: saha, gecmis, bekleyen_senkron: bekleyen,
  };
  return { ...govde, paket_hash: await sha256Hex(stableStringify(govde)) };
}

// Tamamlamadan önce: veriler sunucuda doğrulanamıyorsa yedek indirilir ve kullanıcıya açıkça sorulur.
// Dönüş: true → tamamlama sürsün, false → vazgeçildi.
async function tamamlamaOncesiGuvence(denetimId) {
  const sonuc = await Sync.tamamlamaGuvencesi(denetimId);
  if (sonuc.devam) return true;
  const onay = confirm(`Veriler sunucuda doğrulanamadı: ${sonuc.neden}.

Veri cihazınızda duruyor. Tamamlamadan önce bu denetimin YEDEĞİ indirilecek. Yine de tamamlansın mı?`);
  if (!onay) return false;
  await yedekIndir([denetimId]);
  return true;
}

// iPhone'da paylaşım açılamazsa indirme bağlantısı hiçbir şey kaydetmeden "başarılı" görünebilir;
// veri bırakılmadan önce dosyanın kaydedildiği kullanıcıya sorulur.
async function yedekAlVeOnayla(id, sonuc) {
  if (!await yedekIndir([id], null, { tumDosyalar: true })) return false;
  return confirm(`Yedek dosyasını kaydettiniz mi (Dosyalar / İndirilenler)? “Tamam” derseniz ${sonuc}`);
}

async function yedekIndir(idler, button = null, secenek = {}) {
  if (button) button.disabled = true;
  try {
    const paket = await yedekPaketiOlustur(idler, secenek);
    if (!paket.denetimler.length) { toast('Yedeklenecek denetim bulunamadı'); return; }
    const ad = paket.denetimler.length === 1
      ? `AVES_${String(paket.denetimler[0].asansor_seri_no || 'denetim').replace(/[^A-Za-z0-9._-]+/g, '_')}_${paket.olusturuldu.slice(0, 10)}_yedek.json`
      : `AVES_cihaz_yedegi_${paket.olusturuldu.slice(0, 10)}.json`;
    await yedekDosyasiIndir(ad, paket);
    for (const item of paket.denetimler) await DB.kvSet(`fr65_yedek_${item.id}`, { at: paket.olusturuldu, paket_hash: paket.paket_hash });
    toast(`${paket.denetimler.length} denetimlik yedek hazırlandı`);
    return true;
  } catch (error) {
    if (!(error && error.name === 'AbortError')) {
      console.error('Yedek oluşturulamadı', error);
      toast('Yedek oluşturulamadı; veriler cihazda korunuyor');
    }
  } finally { if (button) button.disabled = false; }
}

// Seçim ekranı anında açılır; yalnız cihazdaki kayıt listesini okur.
async function yedekSecimiGoster() {
  const denetimler = (await DB.all('denetimler')).filter(denetimGorunebilirMi)
    .sort((a, b) => String(b.denetim_tarihi || '').localeCompare(String(a.denetim_tarihi || '')));
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal">
      <button class="close" aria-label="Kapat">×</button>
      <h3>Yedek al</h3>
      ${denetimler.length ? `<label class="backup-all"><input type="checkbox" id="yedekTumu"> Tümünü seç (${denetimler.length})</label>
      <div class="backup-list">${denetimler.map(item => `<label class="backup-row"><input type="checkbox" class="yedek-sec" value="${esc(item.id)}"><span><b>${esc(item.musteri_unvani || 'Firma yok')}</b><small>${esc(item.asansor_seri_no || '')} · ${esc(item.modul || '')} · ${esc(item.denetim_tarihi || '')}</small></span></label>`).join('')}</div>
      <button class="btn btn-primary" id="yedekIndir" disabled>Yedeği indir</button>
      <small class="backup-note">Veriler girdikçe ve bağlantı varken sunucuya zaten yedeklenir. Bu dosya ek bir güvenlik kopyasıdır; fotoğraf dosyaları dahil değildir.</small>`
        : '<div class="empty">Yedeklenecek denetim yok.</div>'}
    </div>`;
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.querySelector('.close').onclick = close;
  ov.onclick = event => { if (event.target === ov) close(); };
  const download = ov.querySelector('#yedekIndir');
  if (!download) return;
  const boxes = [...ov.querySelectorAll('.yedek-sec')];
  const refresh = () => {
    const n = boxes.filter(box => box.checked).length;
    download.disabled = n === 0;
    download.textContent = n ? `Yedeği indir (${n})` : 'Yedeği indir';
    ov.querySelector('#yedekTumu').checked = n === boxes.length;
  };
  ov.querySelector('#yedekTumu').onchange = event => { boxes.forEach(box => { box.checked = event.target.checked; }); refresh(); };
  boxes.forEach(box => { box.onchange = refresh; });
  download.onclick = async () => {
    await yedekIndir(boxes.filter(box => box.checked).map(box => box.value), download);
    close();
  };
}

// Tanılama paylaşımı: cihazın teknik durumu tek dosyada (saha cevabı, firma adı, parola içermez).
async function tanilamaGirdisiTopla() {
  const outbox = await DB.outboxAll();
  const denetimler = await DB.all('denetimler');
  const fotolar = (await DB.all('fotograflar')).filter(f => f.sync_status === 'pending' && f.blob).length;
  const hazirIdler = [];
  for (const d of denetimler) {
    const marker = await DB.kvGet(`offline_ready_${d.id}`);
    if (marker) hazirIdler.push(d.id);
  }
  const persist = await DB.kvGet('storage_persist');
  let bosAlanMb = null;
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (est.quota) bosAlanMb = Math.round(Math.max(0, est.quota - (est.usage || 0)) / 1024 / 1024);
    }
  } catch { bosAlanMb = null; }
  return {
    simdi: new Date().toISOString(), uygulama: APP_VERSION,
    eposta: Profile.email || API.email || null, rol: Profile.role || null,
    cihazId: await getDeviceId(), userAgent: navigator.userAgent, cevrimici: navigator.onLine,
    kuruluUygulama: isNativeApp() || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true,
    serviceWorker: !('serviceWorker' in navigator) ? 'desteklenmiyor' : navigator.serviceWorker.controller ? 'etkin' : 'kontrol yok',
    kaliciDepolama: !persist ? 'bilinmiyor' : persist.granted ? 'verildi' : persist.supported ? 'verilmedi' : 'desteklenmiyor',
    bosAlanMb, outbox, denetimler, hazirIdler, bekleyenFotograf: fotolar,
    senkronUyarisi: await DB.kvGet('sync_warning'),
    hatalar: (await DB.kvGet('hata_gunlugu')) || [],
  };
}

async function tanilamaPaylas() {
  try {
    const rapor = AVES_TANILAMA.olustur(await tanilamaGirdisiTopla());
    const ad = `AVES_tanilama_${rapor.olusturuldu.slice(0, 16).replace(/[-:T]/g, '')}.json`;
    await dosyaIndir(new File([JSON.stringify(rapor, null, 2)], ad, { type: 'application/json' }));
    toast('Tanılama dosyası hazırlandı; destek ekibine gönderin');
  } catch (error) {
    if (!(error && error.name === 'AbortError')) {
      console.error('Tanılama hazırlanamadı', error);
      toast('Tanılama dosyası hazırlanamadı');
    }
  }
}

// Yönetici / teknik müdür: hangi cihaz neyi sunucuya gönderemedi. Cihazlar durumlarını kendileri bildirir
// (çevrimdışı cihaz son bildirdiği durumu gösterir; "haber yok" süresi görünür).
async function cihazDurumlariniGoster() {
  if (!Profile.canSeeAllInspections) { toast('Bu görünüm yalnız yönetici ve teknik müdür içindir'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal fr65-ozet">
      <button class="close" aria-label="Kapat">×</button>
      <h3>Cihaz senkron durumları</h3>
      <div id="cihazIcerik" class="photo-help">Yükleniyor…</div>
    </div>`;
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.querySelector('.close').onclick = close;
  ov.onclick = event => { if (event.target === ov) close(); };
  const icerik = ov.querySelector('#cihazIcerik');
  try {
    const kayitlar = await API.select('cihaz_senkron_durumu', 'select=*&order=bildirildi_at.desc&limit=300');
    const kisiler = new Map();
    try { (await API.select('kullanici_profilleri', 'select=email,ad_soyad')).forEach(p => kisiler.set(String(p.email).toLowerCase(), p.ad_soyad)); }
    catch (error) { console.warn('Kullanıcı adları okunamadı', error); }
    const idler = [...new Set(kayitlar.flatMap(k => (k.denetimler || []).map(d => d.id)))].filter(id => AVES_CIHAZ_DURUMU.UUID.test(id)).slice(0, 80);
    const denetimAdlari = new Map();
    if (idler.length) {
      try { (await API.select('denetimler', `select=id,musteri_unvani,asansor_seri_no&id=in.(${idler.join(',')})`)).forEach(d => denetimAdlari.set(d.id, `${d.musteri_unvani || 'Firma yok'} · ${d.asansor_seri_no || '-'}`)); }
      catch (error) { console.warn('Denetim adları okunamadı', error); }
    }
    const simdi = Date.now();
    const sirali = AVES_CIHAZ_DURUMU.sirala(kayitlar, simdi);
    const etiket = { sorunlu: ['Sorunlu', 'bad'], sessiz: ['Haber yok', 'bad'], bekliyor: ['Bekliyor', 'pending'], temiz: ['Eşitlenmiş', 'ok'] };
    if (!sirali.length) { icerik.innerHTML = 'Henüz hiçbir cihaz durum bildirmedi. Mühendislerin uygulamayı güncelleyip açması gerekir.'; return; }
    const sorunSayisi = sirali.filter(x => x.seviye !== 'temiz').length;
    icerik.className = '';
    icerik.innerHTML = `<div class="photo-help">${sorunSayisi ? `${sorunSayisi} cihazda eşitlenmemiş iş var` : 'Tüm cihazlar eşitlenmiş görünüyor'}. Her cihaz durumunu açıkken ve bağlantı varken bildirir; yaşı satırda yazar.</div>` +
      sirali.map(({ satir, seviye, nedenler, bekleSaat }) => {
        const ad = kisiler.get(String(satir.email).toLowerCase()) || satir.email;
        const [metin, css] = etiket[seviye];
        const kayitlarHtml = (satir.denetimler || []).map(d => `<div class="sync-review-row ${d.cakisma ? 'is-conflict' : ''}"><b>${esc(denetimAdlari.get(d.id) || `Denetim ${String(d.id).slice(0, 8)}`)}</b><small>${[d.bekleyen && `${d.bekleyen} işlem`, d.cakisma && `${d.cakisma} çakışma`, d.yetki && `${d.yetki} yetki incelemesi`].filter(Boolean).join(' · ')}</small></div>`).join('');
        return `<section class="fr65-ozet-bolum"><h4>${esc(ad)} <span class="pill ${css}">${metin}</span></h4>
            <div class="fr65-ozet-satir"><span>Cihaz · sürüm</span><b>${esc(String(satir.cihaz_id).slice(0, 8))} · ${esc(satir.uygulama_surumu || '-')}</b></div>
            <div class="fr65-ozet-satir"><span>Son bildirim</span><b>${esc(AVES_CIHAZ_DURUMU.gecenSure(satir.bildirildi_at, simdi))}${satir.cevrimici ? '' : ' (çevrimdışıydı)'}</b></div>
            ${nedenler.length ? `<div class="fr65-ozet-satir"><span>Durum</span><b>${esc(nedenler.join(' · '))}</b></div>` : ''}
            ${bekleSaat >= 1 ? `<div class="fr65-ozet-satir"><span>En eski bekleyen</span><b>${esc(String(bekleSaat))} saattir</b></div>` : ''}
            ${satir.son_hata ? `<div class="fr65-ozet-satir"><span>Son hata</span><b>${esc(satir.son_hata)}</b></div>` : ''}
            ${kayitlarHtml}</section>`;
      }).join('');
  } catch (error) {
    icerik.textContent = error && error.status === 404
      ? 'Sunucuda cihaz durumu tablosu henüz kurulmamış (migration 87 uygulanmalı).'
      : 'Cihaz durumları okunamadı. Bağlantıyı kontrol edip tekrar deneyin.';
  }
}

// Yedek dosyasından geri yükleme: yalnız cihazda olmayan kayıtlar eklenir; cihazdaki hiçbir kayıt ezilmez.
// FR.65 kaydı "yeni kayıt" gibi gönderilir (sunucuda varsa ezilmez). Modül G'de yerel kopya geri konur ve
// yalnız yedek alındığında gönderilmemiş olan işlemler kuyruğa döner; gönderilmiş cevaplarda sunucu esastır.
// Yedekten sonra sunucuda değişmiş cevaplar yeniden gönderilmez (kopyaları yedek dosyasında durur).
let sonGeriYuklemeAtlanan = [];

async function modulGGonderilecekler(paket, d) {
  const bekleyen = (Array.isArray(paket.bekleyen_senkron) ? paket.bekleyen_senkron : [])
    .filter(item => item && item.inspection_id === d.id).sort((a, b) => (a.seq || 0) - (b.seq || 0));
  const sonuc = { islemler: [], atlanan: [], sunucuSatirlari: new Map() };
  if (!bekleyen.length) return sonuc;
  if (!navigator.onLine || !API.loggedIn) return null; // sunucudakiyle karşılaştırılamadan gönderilmez
  const satirlar = new Map((await API.selectPaged('saha_kontrol', `select=id,durum,aciklama,olcum_degerleri,updated_at&denetim_id=eq.${d.id}&order=id.asc`)).map(r => [r.id, r]));
  const [denetim] = await API.select('denetimler', `select=id,denetim_durumu,seri_numaralari,updated_at&id=eq.${d.id}`);
  const yedekZamani = Date.parse(paket.olusturuldu || '') || 0;
  const ayni = (a, b, alanlar) => alanlar.every(k => stableStringify(a[k] ?? null) === stableStringify(b[k] ?? null));
  for (const item of bekleyen) {
    const tablo = item.table;
    if (item.insert_only || item.conditional_update || item.op === 'delete' || !['saha_kontrol', 'denetimler'].includes(tablo)) { sonuc.islemler.push(item); continue; }
    const alanlar = tablo === 'saha_kontrol' ? ['durum', 'aciklama', 'olcum_degerleri'] : ['denetim_durumu', 'seri_numaralari'];
    const gonder = [];
    for (const row of [].concat(item.rows || [])) {
      const sunucuda = tablo === 'saha_kontrol' ? satirlar.get(row.id) : denetim;
      if (!sunucuda || (Date.parse(sunucuda.updated_at || '') || 0) <= yedekZamani) { gonder.push(row); continue; }
      if (tablo === 'saha_kontrol') sonuc.sunucuSatirlari.set(row.id, sunucuda);
      if (!ayni(row, sunucuda, alanlar)) sonuc.atlanan.push({ madde: row.madde_id || 'denetim bilgisi', yedekteki: row.durum || row.denetim_durumu || '' });
    }
    if (gonder.length) sonuc.islemler.push({ ...item, rows: Array.isArray(item.rows) ? gonder : gonder[0] });
  }
  return sonuc;
}

async function modulGGeriYukle(paket, d, gonderilecek) {
  for (const { seq, ...item } of gonderilecek.islemler) {
    if (item.sync_status === 'sending' || item.sync_status === 'retry') item.sync_status = 'pending';
    await DB.outboxAdd(item);
  }
  const satirlar = (Array.isArray(paket.saha_kontrol) ? paket.saha_kontrol : []).filter(row => row && row.denetim_id === d.id && row.id);
  if (satirlar.length) await DB.putAll('saha', satirlar.map(row => ({ ...row, ...gonderilecek.sunucuSatirlari.get(row.id) })));
  await DB.put('denetimler', d); // en son: yarıda kalırsa kayıt "yok" görünür ve geri yükleme tekrarlanabilir
}

async function yedekGeriYuklemePlani(paket) {
  const yerel = await DB.all('denetimler');
  const bekleyenSilme = new Set((await DB.outboxAll()).filter(item => item.op === 'delete' && item.table === 'denetimler')
    .map(item => ((item.filter || '').match(/id=eq\.(.+)/) || [])[1]).filter(Boolean));
  return AVES_YEDEK.planla(paket, {
    yerelIdler: new Set(yerel.map(item => item.id)),
    bekleyenSilme,
    gorunebilir: denetimGorunebilirMi,
    fr65Mi: fr65SahaKaydiMi,
  });
}

async function yedekGeriYukle(paket, secilenIdler) {
  const secili = new Set(secilenIdler);
  const plan = await yedekGeriYuklemePlani(paket); // yükleme anında yeniden denetlenir
  let eklenen = 0;
  sonGeriYuklemeAtlanan = [];
  for (const kayit of plan.kayitlar) {
    if (!kayit.yuklenebilir || !secili.has(kayit.id)) continue;
    const d = JSON.parse(JSON.stringify(kayit.denetim));
    let gonderilecek = null;
    if (!fr65SahaKaydiMi(d)) {
      gonderilecek = await modulGGonderilecekler(paket, d);
      if (!gonderilecek) { toast('Gönderilmemiş cevap içeren Modül G yedeği internet varken geri yüklenir'); continue; }
      sonGeriYuklemeAtlanan.push(...gonderilecek.atlanan);
    }
    const silinenler = (await DB.kvGet('deleted_ids')) || [];
    if (silinenler.includes(d.id)) await DB.kvSet('deleted_ids', silinenler.filter(x => x !== d.id));
    // Daha önce silinmiş kaydı bilerek geri yüklemek: eşitleme onu yeniden kaldırmasın.
    await DB.kvSet('geri_yuklenen_ids', [...new Set([...((await DB.kvGet('geri_yuklenen_ids')) || []), d.id])]);
    for (const row of AVES_YEDEK.gecmisSatirlari(paket, d.id)) await DB.put('gecmis', row);
    for (const { veri_base64: veri, ...foto } of (Array.isArray(paket.fotograflar) ? paket.fotograflar : [])) {
      if (foto.denetim_id !== d.id || !foto.id || !veri || await DB.get('fotograflar', foto.id)) continue;
      await DB.put('fotograflar', { ...foto, blob: base64Blob(veri, foto.mime_type), sync_status: 'pending' });
    }
    for (const { veri_base64: veri, ...kayitPdf } of (Array.isArray(paket.teknik_pdf) ? paket.teknik_pdf : [])) {
      if (kayitPdf.denetim_id !== d.id || !veri || await DB.get('teknik_pdf', d.id)) continue;
      await DB.put('teknik_pdf', { ...kayitPdf, blob: base64Blob(veri, 'application/pdf') });
    }
    if (fr65SahaKaydiMi(d)) await localWrite('denetimler', d, 'denetimler', { insert_only: true });
    else await modulGGeriYukle(paket, d, gonderilecek);
    eklenen++;
  }
  if (eklenen) { await Sync.updatePill(); Sync.schedulePush(); }
  return eklenen;
}

function yedekGeriYuklemeGoster() {
  if (!Profile.canCreate) { toast('Geri yükleme için denetim oluşturma yetkisi gerekir'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal">
      <button class="close" aria-label="Kapat">×</button>
      <h3>Yedekten geri yükle</h3>
      <div id="geriIcerik">
        <p class="backup-note">Daha önce “Yedek al” ile indirdiğiniz .json dosyasını seçin. Yalnız bu cihazda bulunmayan kayıtlar eklenir; cihazdaki hiçbir kayıt değiştirilmez. Modül G’de yedek alındığında gönderilmemiş cevaplar sunucuya yeniden gönderilir.</p>
        <input type="file" id="geriDosya" accept=".json,application/json">
      </div>
    </div>`;
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.querySelector('.close').onclick = close;
  ov.onclick = event => { if (event.target === ov) close(); };
  const icerik = ov.querySelector('#geriIcerik');
  ov.querySelector('#geriDosya').onchange = async event => {
    const dosya = event.target.files && event.target.files[0];
    if (!dosya) return;
    let paket;
    try { paket = JSON.parse(await dosya.text()); }
    catch { icerik.innerHTML = '<div class="empty">Dosya okunamadı; geçerli bir AVES yedeği değil. Hiçbir şey geri yüklenmedi.</div>'; return; }
    const dogru = await AVES_YEDEK.dogrula(paket, { sha256Hex, stableStringify });
    if (!dogru.ok) { icerik.innerHTML = `<div class="empty">${esc(dogru.hata)}</div>`; return; }
    const plan = await yedekGeriYuklemePlani(paket);
    icerik.innerHTML = `<div class="backup-list">${plan.kayitlar.map((k, i) => `<label class="backup-row"><input type="checkbox" class="geri-sec" value="${esc(k.id || '')}" ${k.yuklenebilir ? 'checked' : 'disabled'}><span><b>${esc(k.denetim?.musteri_unvani || 'Firma yok')}</b><small>${esc(k.denetim?.asansor_seri_no || '')} · ${esc(k.denetim?.modul || '')} · ${esc(k.neden)}</small></span></label>`).join('')}</div>
        <button class="btn btn-primary" id="geriYukle" ${plan.yuklenebilirSayisi ? '' : 'disabled'}>Seçilenleri geri yükle</button>
        <small class="backup-note">Yedek ${esc(String(paket.olusturuldu || '').slice(0, 10))} tarihli. Gönderilmemiş fotoğraflar: ${(paket.fotograflar || []).length}.</small>`;
    const dugme = icerik.querySelector('#geriYukle');
    const kutular = [...icerik.querySelectorAll('.geri-sec:not([disabled])')];
    const yenile = () => {
      const n = kutular.filter(kutu => kutu.checked).length;
      dugme.disabled = n === 0;
      dugme.textContent = n ? `Seçilenleri geri yükle (${n})` : 'Seçilenleri geri yükle';
    };
    kutular.forEach(kutu => { kutu.onchange = yenile; });
    yenile();
    dugme.onclick = async () => {
      dugme.disabled = true;
      try {
        const eklenen = await yedekGeriYukle(paket, kutular.filter(kutu => kutu.checked).map(kutu => kutu.value));
        toast(eklenen ? `${eklenen} denetim geri yüklendi` : 'Hiçbir kayıt geri yüklenmedi');
        showList();
        if (!sonGeriYuklemeAtlanan.length) { close(); return; }
        icerik.innerHTML = `<p class="backup-note">Aşağıdaki cevaplar yedekten sonra sunucuda değiştiği için <b>gönderilmedi</b>; sunucudaki cevap geçerli. Yedek dosyasını saklayın.</p>
          <div class="backup-list">${sonGeriYuklemeAtlanan.map(a => `<div class="backup-row"><span><b>${esc(a.madde)}</b><small>Yedekteki: ${esc(a.yedekteki || 'boş')}</small></span></div>`).join('')}</div>`;
      } catch (error) {
        console.error('Geri yükleme başarısız', error);
        toast('Geri yükleme tamamlanamadı; cihazdaki kayıtlar değişmedi');
        dugme.disabled = false;
      }
    };
  };
}
