# AVES Saha native SQLite işlem günlüğü — kontrollü pilot

Amaç: Denetçi 100 madde doldururken uygulama zorla kapanırsa, native pakette gönderilmemiş cevapları ikinci bir kalıcı katmanda korumak. Mevcut IndexedDB ve outbox akışı değişmeden kalır; native paket için SQLite günlüğü eklenir. PWA aynı şekilde çalışır.

Değişim noktaları: `app/db.js` içindeki `putAllWithOutbox`, `outboxPut`, `outboxDel`, `open`; yeni `app/native-journal.js`; native paket bağımlılığı ve iki platform derleme testi. Denetim cevabı, geçmiş olayı ve outbox IndexedDB'de zaten tek transaction içindeydi; bu davranış korunur.

Kabul: Android/iOS derlemesi; web statik ve duman testleri; native journal davranış testi; gerçek cihazda 100 madde, zorla kapat, uçak modunda aç, tüm cevapları kontrol et; sunucuya gönderim doğrulaması.

Sınır: Fotoğraf/teknik PDF/oturum native günlüğe alınmadı. Safari PWA IndexedDB verisi kurulu pakete kendiliğinden taşınmaz. Bunlar ayrı işlerdir. Üretime birleştirme ve sahaya dağıtım için diğer ajan diff incelemesi ve kullanıcı onayı gerekir.

Bağımsız inceleme (merge öncesi): IndexedDB bütünüyle silinirse oturum ve profil de gider; SQLite'daki bekleyen cevaplar kurtarılabilse de uygulama çevrimdışı giriş ekranında kalabilir. Bu pilot, çevrimdışı soğuk açılış gereksinimini tek başına karşılamaz. Doğrudan `outboxAdd` ile oluşturulan silme işlemleri de günlüğe alınmıyor. SQLite onayı ile IndexedDB kuyruk silme arasında kapanma olursa aynı işlem tekrar gönderilebilir; sunucu idempotency doğrulaması gerekir. Bu üç konu kapanmadan veri güvenliği tamamlandı veya saha dağıtımına hazır denmez.
