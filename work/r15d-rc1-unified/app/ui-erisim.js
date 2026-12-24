/* ============================================================
   AVES Saha Denetim — erişim kuralları (migration 89)
   Yöneticinin devam eden denetim listesi ve silme, takip isteme/onaylama.
   Sunucuda kurallar kurulu değilse (404) eski davranış sürer.
   ============================================================ */
'use strict';

async function erisimOnbellegiYukle() {
  const kayit = await DB.kvGet('erisim_durumu');
  erisimDurumu = kayit && kayit.email === normEmail(Profile.email) ? kayit : { etkin: false, devamEden: [], talepler: [] };
}

async function erisimOnbellegiKaydet() {
  await DB.kvSet('erisim_durumu', erisimDurumu);
}

async function erisimBilgisiniYenile() {
  if (!navigator.onLine || !API.loggedIn || !Profile.email) return;
  await erisimOnbellegiYukle();
  try {
    const devamEden = await API.rpc('aves_devam_eden_denetimler', {});
    const talepler = await API.select('takip_talepleri', 'select=*&order=istendi_at.desc&limit=200');
    erisimDurumu = { email: normEmail(Profile.email), etkin: true, devamEden: devamEden || [], talepler };
  } catch (error) {
    if (error.status !== 404) return; // bağlantı sorunu: son bilinen durum korunur
    erisimDurumu = { email: normEmail(Profile.email), etkin: false, devamEden: [], talepler: [] };
  }
  await erisimOnbellegiKaydet();
}

async function takipTalebiGonder(d) {
  if (!navigator.onLine) { toast('Takip talebi için internet bağlantısı gerekir'); return false; }
  try {
    await API.insertIgnoreDuplicates('takip_talepleri', [{
      id: crypto.randomUUID(), kaynak_denetim_id: d.id,
      kaynak_etiketi: `${d.musteri_unvani || ''} · ${d.asansor_seri_no || ''} · ${d.denetim_tarihi || ''}`,
      isteyen_email: Profile.email, isteyen_ad: Profile.name, durum: 'bekliyor',
    }]);
  } catch (error) {
    toast(error.status === 409 ? 'Bu denetim için açık bir takip talebi zaten var' : 'Takip talebi gönderilemedi');
    return false;
  }
  await erisimBilgisiniYenile();
  toast('Takip talebi yöneticiye gönderildi');
  return true;
}

async function takipTalebiKarari(talep, durum, atanan) {
  const resp = await API.authFetch(`/rest/v1/takip_talepleri?id=eq.${encodeURIComponent(talep.id)}`, {
    method: 'PATCH', headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({ durum, atanan_email: atanan ? atanan.email : null, atanan_ad: atanan ? atanan.ad : null, karar_veren: Profile.email, karar_at: new Date().toISOString() }),
  });
  if (!resp.ok) throw new Error(`Talep güncellenemedi (${resp.status})`);
}

async function erisimPaneliCiz() {
  const panel = document.getElementById('erisimPanel');
  if (!panel || !Profile.canSeeAllInspections || !erisimDurumu.etkin) return;
  const talepler = erisimDurumu.talepler.filter(t => t.durum === 'bekliyor');
  let muhendisler = [];
  if (talepler.length && navigator.onLine) {
    try { muhendisler = await API.select('kullanici_profilleri', 'select=email,ad_soyad&aktif=eq.true&rol=eq.muhendis&order=ad_soyad.asc'); } catch { /* yalnız isteyen seçilebilir */ }
  }
  const secenekler = t => {
    const liste = [{ email: t.isteyen_email, ad_soyad: t.isteyen_ad }, ...muhendisler.filter(m => normEmail(m.email) !== normEmail(t.isteyen_email))];
    return liste.map(m => `<option value="${esc(m.email)}" data-ad="${esc(m.ad_soyad || m.email)}">${esc(m.ad_soyad || m.email)}</option>`).join('');
  };
  const zaman = iso => (iso ? new Date(iso).toLocaleString('tr-TR', { dateStyle: 'short', timeStyle: 'short' }) : '-');
  // Yeniden çizim, yöneticinin seçtiği mühendisi sıfırlamasın.
  const secimler = new Map([...panel.querySelectorAll('[data-talep]')].map(satir => [satir.dataset.talep, satir.querySelector('select').selectedOptions[0]]));
  panel.innerHTML = `
    ${talepler.length ? `<h3>Takip talepleri</h3>${talepler.map(t => `<div class="sync-review-row" data-talep="${esc(t.id)}">
      <b>${esc(t.kaynak_etiketi || 'Denetim')}</b><small>İsteyen: ${esc(t.isteyen_ad || t.isteyen_email)}</small>
      <select class="field full" aria-label="Takibi yapacak mühendis">${secenekler(t)}</select>
      <button type="button" class="btn btn-primary" data-talep-onay="${esc(t.id)}">Onayla</button>
      <button type="button" class="btn btn-ghost" data-talep-ret="${esc(t.id)}">Reddet</button></div>`).join('')}` : ''}
    ${erisimDurumu.devamEden.length ? `<h3>Devam eden denetimler</h3><div class="photo-help">Bitene kadar içeriği açılamaz. Sayılar sunucuya ulaşan kayıtlardır.</div>
      ${erisimDurumu.devamEden.map(d => `<div class="sync-review-row" data-devam="${esc(d.id)}">
      <b>${esc(d.musteri_unvani || 'Firma yok')} · ${esc(d.asansor_seri_no || '-')}</b>
      <small>${esc(d.olusturan_ad || d.olusturan_email || '')} · açıldı ${esc(zaman(d.created_at))} · son eşitleme ${esc(zaman(d.updated_at))} · ${Number(d.cevap_sayisi) || 0} cevap · ${Number(d.foto_sayisi) || 0} fotoğraf</small>
      <button type="button" class="btn btn-ghost" data-devam-sil="${esc(d.id)}">Sil</button></div>`).join('')}` : ''}`;

  panel.querySelectorAll('[data-talep]').forEach(satir => {
    const onceki = secimler.get(satir.dataset.talep);
    if (!onceki) return;
    const sec = satir.querySelector('select');
    if (![...sec.options].some(o => o.value === onceki.value)) sec.add(onceki);
    sec.value = onceki.value;
  });

  panel.querySelectorAll('[data-talep-onay], [data-talep-ret]').forEach(dugme => { dugme.onclick = async () => {
    const id = dugme.dataset.talepOnay || dugme.dataset.talepRet;
    const talep = erisimDurumu.talepler.find(t => t.id === id);
    const secili = dugme.closest('[data-talep]').querySelector('select').selectedOptions[0];
    dugme.disabled = true;
    try {
      await takipTalebiKarari(talep, dugme.dataset.talepOnay ? 'onaylandi' : 'reddedildi',
        dugme.dataset.talepOnay ? { email: secili.value, ad: secili.dataset.ad } : null);
      await erisimBilgisiniYenile();
      await erisimPaneliCiz();
    } catch (error) { toast(error.message); dugme.disabled = false; }
  }; });

  panel.querySelectorAll('[data-devam-sil]').forEach(dugme => { dugme.onclick = async () => {
    const d = erisimDurumu.devamEden.find(item => item.id === dugme.dataset.devamSil);
    if (!navigator.onLine) { toast('Silmek için internet bağlantısı gerekir'); return; }
    if (!confirm(`"${d.musteri_unvani || ''} · ${d.asansor_seri_no || ''}" silinecek.\n${Number(d.cevap_sayisi) || 0} cevap, son eşitleme ${zaman(d.updated_at)}.\nKayıt 30 gün saklanır; bu süre içinde yönetim geri yükletebilir.`)) return;
    dugme.disabled = true;
    try {
      await API.rpc('aves_denetim_sil', { p_id: d.id });
      await DB.deleteInspectionLocal(d.id);
      erisimDurumu.devamEden = erisimDurumu.devamEden.filter(item => item.id !== d.id);
      await erisimOnbellegiKaydet();
      await erisimPaneliCiz();
      toast('Denetim silindi');
    } catch (error) {
      console.warn('Devam eden denetim silinemedi', error.message);
      toast('Silinemedi; bağlantıyı kontrol edip yeniden deneyin');
      dugme.disabled = false;
    }
  }; });
}

/* ---- Tek cihaz (migration 90): giriş yapan cihaz aktif olur; pasif cihaz göndermez, hiçbir şey silmez. ---- */
async function cihazPasifMi() { return !!(await DB.kvGet('cihaz_pasif')); }

async function cihazDurumunuYaz(pasif) {
  await DB.kvSet('cihaz_pasif', pasif);
  cihazBandiCiz(pasif);
}

async function aktifCihazKaydi() {
  const rows = await API.select('aktif_cihaz', 'select=cihaz_id&limit=1'); // RLS yalnız kendi satırını verir
  return rows[0] || null;
}

async function cihaziSahiplen() {
  try { await API.rpc('aves_cihazi_aktiflestir', { p_cihaz: await getDeviceId() }); }
  catch (error) { if (error.status !== 404) return false; }
  await cihazDurumunuYaz(false);
  return true;
}

async function cihazKontrol() {
  if (!navigator.onLine || !API.loggedIn) { const pasif = await cihazPasifMi(); cihazBandiCiz(pasif); return pasif; }
  try {
    const kayit = await aktifCihazKaydi();
    if (!kayit) { await cihaziSahiplen(); return false; }
    const pasif = kayit.cihaz_id !== await getDeviceId();
    await cihazDurumunuYaz(pasif);
    return pasif;
  } catch (error) {
    if (error.status === 404) { await cihazDurumunuYaz(false); return false; }
    return cihazPasifMi(); // bağlantı sorunu: son bilinen durum
  }
}

async function bekleyenKayitSayisi() {
  return (await DB.outboxCount()) + (await Sync.bekleyenFotoSayisi());
}

const devralmaUyarisi = (n) => `Bu cihazda gönderilmemiş ${n} kayıt var. Gönderilirse diğer cihazda sonradan girdiğiniz cevapların üzerine yazabilir.\n\nTamam: bu cihazda devam et ve gönder.\nİptal: gönderme (kayıtlar bu cihazda kalır).`;

async function girisCihaziSahiplen() {
  let karsilastirilamadi = false;
  try {
    const kayit = await aktifCihazKaydi();
    const bekleyen = await bekleyenKayitSayisi();
    if (kayit && kayit.cihaz_id !== await getDeviceId() && bekleyen > 0 && !confirm(devralmaUyarisi(bekleyen))) {
      await cihazDurumunuYaz(true);
      return;
    }
    if (kayit && kayit.cihaz_id !== await getDeviceId() && bekleyen > 0) {
      try { await Sync.devralmaCakismalariniAyir(); } catch { karsilastirilamadi = true; }
    }
  } catch { /* sunucu kuralı yoksa ya da bağlantı zayıfsa giriş engellenmez */ }
  // Eski cevaplar karşılaştırılmadan gönderilmez: cihaz pasif kalır, "Bu cihazda devam et" ile yeniden denenir.
  if (karsilastirilamadi) { await cihazDurumunuYaz(true); toast('Sunucuya ulaşılamadı; kayıtlar gönderilmedi'); return; }
  await cihaziSahiplen();
}

// Sunucu oturumu iptal ettiyse uygulama sessizce beklemez: kullanıcıya söyler ve giriş ekranını açar.
// Yerel kayıtlara ve saklı oturuma dokunulmaz: yeni giriş başarılı olmadan oturum silinirse, çekmeyen telefonda
// denetçi uygulamaya geri dönemez. Başarılı giriş eskisinin üzerine yazar.
function oturumBandiCiz(dustu) {
  let bant = document.getElementById('oturumBandi');
  if (!dustu) { if (bant) bant.remove(); return; }
  if (bant) return;
  bant = document.createElement('div');
  bant.id = 'oturumBandi';
  bant.className = 'sync-review-row';
  bant.setAttribute('role', 'alert');
  bant.innerHTML = '<b>Oturumunuz düştü</b><small>Kayıtlar gönderilmiyor; cihazda korunuyor. Yeniden giriş yapın.</small><button type="button" class="btn btn-primary" id="oturumGiris">Giriş yap</button>';
  document.getElementById('app').before(bant);
  bant.querySelector('button').onclick = async () => {
    if (!navigator.onLine) { toast('Giriş için internet bağlantısı gerekir; kayıtlar cihazda korunuyor'); return; }
    try { await UI.flushPendingEdits(); } catch { /* form taslağı ayrıca korunur */ }
    UI.showLogin();
  };
}

function cihazBandiCiz(pasif) {
  let bant = document.getElementById('cihazBandi');
  if (!pasif || !API.loggedIn) { if (bant) bant.remove(); return; }
  if (bant) return;
  bant = document.createElement('div');
  bant.id = 'cihazBandi';
  bant.className = 'sync-review-row';
  bant.setAttribute('role', 'alert');
  bant.innerHTML = '<b>Bu hesap başka bir cihazda açık</b><small>Bu cihazdaki kayıtlar gönderilmiyor; silinmez.</small><button type="button" class="btn btn-primary" id="cihazDevam">Bu cihazda devam et</button>';
  document.getElementById('app').before(bant);
  bant.querySelector('button').onclick = async () => {
    if (!navigator.onLine) { toast('Bunun için internet bağlantısı gerekir'); return; }
    const bekleyen = await bekleyenKayitSayisi();
    if (bekleyen > 0 && !confirm(devralmaUyarisi(bekleyen))) return;
    // Gönderim açılmadan önce ayrılır. Karşılaştırılamazsa devralınmaz: eski cevap yeninin üzerine yazabilir.
    if (bekleyen > 0) {
      try { await Sync.devralmaCakismalariniAyir(); }
      catch { toast('Sunucuya ulaşılamadı; yeniden deneyin'); return; }
    }
    if (await cihaziSahiplen()) await Sync.full();
    else toast('Sunucuya ulaşılamadı; yeniden deneyin');
  };
}
