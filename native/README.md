# AVES Saha — Android ve iPhone paket hazırlığı

Bu klasör, saha uygulamasının güncel web dosyalarını Capacitor ile telefona kurulan pakete alır. Android projesi depoda bulunur; iOS simülatör projesi macOS CI ortamında yeniden üretilir. İki paket de aynı `work/r15d-rc1-unified/app/` kaynağını kullanır. Derleme işlerinde bu dalın güncel üretim commitini içermesi zorunludur; bu daldaki bilinçli uygulama değişiklikleri de pakete alınır. Paketlenen `config.js` kopyası ve SHA-256 özeti ayrıca kontrol edilir.

## Bugün kanıtlanan sınır

Paket içindeki HTML/JS/CSS, internet veya Service Worker olmadan yüklenir. Bu, Safari sekmesinin sinyalsizken yeniden açılamaması sorununu hedefler. Giriş daha önce yapılmışsa oturum cihazdaki IndexedDB'den okunur. Denetimler, fotoğraflar ve outbox da şimdilik IndexedDB'de; form taslak günlüğü localStorage'dadır. Paketleme bunları native veritabanına taşımaz ve cihaz depolamasının silinmesine karşı kesin veri garantisi vermez. Mevcut PWA verileri yeni kurulan native uygulamaya kendiliğinden geçmez. Uygulamayı kaldırıp yeniden yüklemek yerel kayıtları silebilir.

## Derleme ve deneme

- Android: `.github/workflows/native-android-spike.yml` debug APK üretir. Debug APK, saha dağıtımı için imzalı üretim sürümü değildir.
- iPhone: `.github/workflows/native-ios-spike.yml` macOS üzerinde iOS simülatör uygulaması üretir. Bu çıktı gerçek iPhone'a kurulamaz. Gerçek cihaz için Mac/Xcode ile kişisel geliştirme imzası veya Apple Developer hesabıyla dağıtım imzası gerekir.
- Her iki iş de `codex/native-offline-20261209` dalında çalışır; üretim dalını otomatik yayınlamaz.

## Gerçek cihaz kabul senaryosu

1. Uygulamayı internetliyken kurup giriş yapın ve bir denetimi cihazda açın.
2. Birkaç metin, ölçü ve fotoğraf kaydedin; cihazda bekleyen işlem sayısını not edin.
3. Uygulamayı tamamen kapatın, uçak modunu açın, ikondan yeniden açın.
4. Aynı denetimi, son yazılan değerleri ve fotoğrafları doğrulayın; yeni bir kayıt ekleyin.
5. Uçak modunu kapatın, senkron tamamlanana dek bekleyin ve sunucudaki sonucu doğrulayın.
6. Android ve iPhone'da ayrı ayrı tekrarlayın. Sistem güncellemesi, depolama temizleme ve uygulamayı kaldırma senaryoları ayrı risklerdir.

Gerçek cihaz testi tamamlanana kadar paket sahaya hazır sayılmaz. Sonraki veri güvence işi: kritik kayıtları native kalıcı depoya alma veya doğrulanmış dış yedeğe otomatik aktarma; bunun için mevcut IndexedDB verilerinin güvenli geçişi tasarlanmalıdır.

## rc3.22.2 yerel işlem günlüğü (pilot)

Native pakette denetim cevapları ve bunlara bağlı gönderim kuyruğu IndexedDB'ye yazılmadan önce ayrıca SQLite işlem günlüğüne kaydedilir. Açılışta gönderilmemiş ve IndexedDB'de bulunmayan işlemler günlükten geri kurulur. Web/PWA bu ek katmanı kullanmaz. SQLite açılamıyorsa native uygulama kayıt ekranına geçmez; verilerin korunduğu yönünde yanlış bir onay göstermez. Günlük, hem ana işlem hem bağlı geçmiş işlemi sunucuya gönderildikten sonra silinir.

Bu aşama yalnız `denetimler`, `saha_kontrol` ve değişim geçmişinin outbox yazma yolunu kapsar. Fotoğraflar, teknik PDF, oturum ve kimi doğrudan `DB.put` yolları hâlâ IndexedDB'dedir. Tam veri güvencesi ve Safari'den native pakete geçiş bu PR'ın sonucu değildir. Native kayıtlar cihazın uygulama alanında tutulur; uygulamayı kaldırmak veya cihazı kaybetmek yerel kopyayı kaybettirebilir. Gerçek Android/iPhone cihaz testi ve bağımsız yedek zorunludur.
