# AVES Saha Android/iPhone paket hazırlığı — 2026-12-09

Kaynak: üretim dalı `6c5a704` (rc3.22.1) + eski `native/` fizibilite dalı. Kullanıcı iki platform için hazırlık istedi; üretime yayın istemedi.

- `native/` dalı üretimle birleştirildi. `work/r15d-rc1-unified/app/` üretimle birebir eş.
- Android/iOS CI işleri güncel `config.js` sürümünü ve paketlenen kopyayı doğrular; kilitli `npm ci` kullanır.
- Android debug APK ve iOS simülatör çıktısı CI iş çıktılarıdır. iOS simülatör çıktısı gerçek telefona kurulamaz.
- Paket uygulama kabuğunun çevrimdışı açılmasını hedefler. Veri IndexedDB/localStorage'da kalır; native kalıcı depo ve PWA verisi geçişi henüz uygulanmadı.
- Doğrulama: yerel statik test 520/520, Android `cap sync` başarılı, paket `config.js` SHA-256 kaynakla eş. Bulut Android/iOS derlemeleri ve fiziksel cihaz denemeleri bekliyor.
- Merge öncesi diğer ajan diff incelemesi ve kullanıcının üretim onayı gerekir.
