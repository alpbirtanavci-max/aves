# Saha erişim kuralları ve veri güvenliği — uygulama planı

**Goal:** Tasarımdaki üç aşamayı uygulamak. **Spec:** `docs/superpowers/specs/2026-12-09-saha-erisim-ve-veri-guvenligi-design.md`
**Execution:** aynı oturumda, `claude/erisim-ve-veri-guvenligi` dalında. Canlıya (Supabase/Cloudflare) hiçbir şey uygulanmaz, push yapılmaz.

## Global Constraints
- `AGENTS.md`: statik test yeşil; sürüm dört dosyada (`R15D-rc3.22.0`); uygulanmış migration düzenlenmez; migration tek `begin…commit`, idempotent.
- Yeni uygulama sürümü **eski veritabanında da** çalışır (yeni tablo/işlev yoksa sessizce eski davranış). Önce uygulama, sonra migration yayınlanır.
- Hiçbir yeni kural cihazdaki gönderilmemiş veriyi silmez.
- Yeni sunucu kuralları mevcut politikaları yeniden yazmaz; **restrictive** politika ve tetikleyici eklenir (geri alma = drop).

## Review Focus
1. Zayıf sinyalde açılış: ağ cevap vermiyor, önbellek var → uygulama açılmalı.
2. Yedekten Modül G geri yükleme: sunucudaki daha yeni cevaplar ezilmemeli.
3. Yönetici cihazında eskiden indirilmiş devam eden kayıt: listeden kalkmalı, kendi bekleyen işlemi silinmemeli.
4. 24 saat dolduktan sonra gelen çevrimdışı düzeltme: reddedilmeli, cihazda kalmalı.
5. Pasif cihaz: gönderemez, kuyruğu aynen kalır, "bu cihazda devam et" sonrası gönderir.

## Tasks
1. **Açılış** — `app/sw.js` gezinme isteği 3 sn sonunda ya da hata/5xx'te önbellekteki `index.html`. Test: `tests/sw-test.mjs` (sw.js'i sahte `self/caches/fetch` ile vm'de çalıştırır).
2. **Fotoğraf gönderimi** — `senkron.js` `full()`, 20 sn zamanlayıcı ve "Şimdi gönder" `bekleyenFotograflariYukle()` çağırır; `ui-foto.js` eşzamanlı çağrıyı tek uçuşa indirir. Test: `tests/smoke/yedek-foto-duman-testi.mjs`.
3. **Yedek/geri yükleme** — yedeğe gönderilmemiş fotoğraflar (`fotograflar[].veri_base64`); `yedek-geri-yukle.js` Modül G'ye izin verir (`tur:'g'`); `ui-yonetim.js` G için satırları doğrudan yerele koyar ve yedekteki `bekleyen_senkron` işlemlerini kuyruğa geri ekler (sunucu cevapları çekmede önceliklidir). Test: aynı duman testi.
4. **Migration 89** — `ilk_tamamlanma_at`, yönetici görünürlüğü, 24 saat, takip talebi ve onayı, `aves_devam_eden_denetimler()`, `aves_denetim_sil(uuid)`. Test: `tests/database/89_erisim_kurallari.sql` (dört persona).
5. **Uygulama: erişim** — devam eden listesi ve silme, yerel gizli kayıt temizliği, 24 saat düğme kuralı, takip iste/onayla. Test: `tests/smoke/erisim-duman-testi.mjs`.
6. **Migration 90 + tek cihaz** — `aktif_cihaz`, `aves_cihazi_aktiflestir(text)`, `x-aves-cihaz` başlığı, yazma tetikleyicisi (`AVES_ESKI_CIHAZ`), uygulamada pasif cihaz şeridi ve gönderim duraklatma. Test: `tests/database/90_tek_cihaz.sql`, aynı duman testi.
7. **Sürüm, CI, RLS kontrol listesi, tüm testler.**

Her görev: önce test, kırmızıyı gör, uygula, yeşili gör, commit.
