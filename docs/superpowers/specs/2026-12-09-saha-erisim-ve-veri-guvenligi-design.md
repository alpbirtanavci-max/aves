# AVES Saha — erişim kuralları ve veri güvenliği tasarımı

Tarih: 09.12.2026 · Durum: **onay bekliyor** · Büyüklük: proje (3 aşama)

## Amaç

Sahada girilen hiçbir cevap kaybolmasın, sessizce ezilmesin; çevrimdışı çalışma güvenilir olsun. Bir denetimi aynı anda tek kişi, tek cihazdan yazsın.

**Başarı:** bir cevap ya sunucudadır ya cihazda görünür biçimde bekliyordur; hiçbir yol onu uyarısız yok etmez.

**Kapsam dışı:** form sitesi (ayrı sohbet), yeni kontrol maddeleri, çıktı şablonları, native/mağaza uygulaması.

**Başarısızlık sayılır:** kural çalışsın diye cihazdaki bir cevabın silinmesi; gizlemenin yalnız ekranda yapılıp sunucunun veriyi yine vermesi.

## Kullanıcının kararları

1. Herkes kendi şirket e-postasıyla girer; kimse başkasının denetimini görmez.
2. Bir kullanıcı aynı anda yalnız bir yerde aktif olabilir.
3. Yönetici bitmemiş denetimi **listede görür ama içine giremez**. Boş açılmış yanlış denetimi görüp siler. Mühendisten bildirim beklenmez.
4. "Tamamen bitti" sonrasında düzenleme en çok **24 saat** mümkündür.
5. Takip denetimi yönetici onayıyla açılır. Mühendis denetim silemez.

## Yaklaşımlar (iki cihazdan yazma sorunu)

| | Ne yapar | Bedeli |
|---|---|---|
| A | Sunucu eski cevabın yenisini ezmesini reddeder, kullanıcıya seçtirir | Veritabanı ve uygulama değişikliği |
| B | Tek cihaz aktif | Çevrimdışı cihaz anında haberdar edilemez |
| C | Cevap saati yeni olan kazanır | Telefon saatine güvenir, sormadan karar verir |

Kullanıcı B'yi istedi (karar 2). Ekip küçük olduğu için A'nın karşılaştırma ekranı yapılmaz; eski cihaz kendiliğinden gönderemez, kullanıcı bilerek gönderir. C elendi.

## Kurallar

"Yönetici" aşağıda `yonetici` ve `teknik_mudur` rollerinin ikisidir (yapıcının değil, öneri; onaya tabi). Canlıda 09.12'de: 4 mühendis, 1 teknik müdür, 1 yönetici.

### Görünürlük
- Durum `Çalışma Tamamlandı` olmadan yönetici başkasının denetiminde yalnız liste bilgisini alır: mühendis, firma, asansör, açılış zamanı, son eşitleme ve sunucudaki cevaplanmış madde/ölçüm/fotoğraf **sayısı**. Cevaplar, ölçümler, fotoğraflar ve PDF kapalıdır; `Gözden Geçirme` de böyledir.
- Bu liste bilgisi ayrı bir sunucu işleviyle verilir; B/E/H1 cevapları `denetimler` satırının içinde durduğu için satırın kendisi yöneticiye açılmaz.
- Sunucuda uygulanır: `denetimler`, `saha_kontrol`, `denetim_degisim_gecmisi`, `denetim_fotograflari`, teknik PDF tablosu ve iki depolama alanı (`denetim-fotograflari`, `denetim-teknik-dosyalari`). Yazma/silme politikaları da aynı kuralla daraltılır.
- Yöneticinin cihazında daha önce indirilmiş devam eden kayıtlar listeden kalkar; **o cihazda gönderilmeyi bekleyen kendi işlemleri silinmez**.
- Mühendis kendi denetimini ve kendisine atanan takibi görür.

### Düzenleme süresi
- İlk tamamlanma zamanını sunucu kendi saatiyle yazar; yeniden açmak süreyi sıfırlamaz.
- 24 saat içinde sahibi gerekçe yazarak açar (mevcut gerekçe akışı). Sonrasında sahibi açamaz.
- Süre dolunca yalnız yönetici açabilir. *(öneri)*
- Düzeltmedeki denetim yönetici listesinde "düzeltmede" olarak salt okunur kalır. *(öneri)*
- Süre dolduktan sonra gelen çevrimdışı düzeltme reddedilir ama cihazda korunur ve gösterilir.

### Takip
- Tamamlanmış Modül G denetiminde mühendis "Takip iste" der; yönetici onaylar ve yapacak mühendisi seçer. Mevcut "Takip Ata" düğmesi devam eden denetimin içinde olduğu için bu adıma taşınır.
- Onaylanmamış takip sunucuda oluşturulamaz.
- Atanan kişi farklıysa yalnız o yazar; önceki denetçi salt okur. *(öneri)*

### Yanlış açılan denetim
Mühendis silemez. Yönetici listede boş olduğunu görüp siler; mevcut silme akışı kullanılır. Ek silme koruması yapılmaz: 4 mühendis, günde en çok 2 denetim, kullanıcı elle takip edebileceğine karar verdi.

### Tek cihaz
- Giriş yapan cihaz "aktif cihaz" olur; sunucu diğer cihazlardan gelen yazmaları (satır ve dosya) reddeder.
- Eski cihazdaki gönderilmemiş cevaplar silinmez, "eski cihazdan bekleyen" olarak gösterilir. Kullanıcı o cihazda "bu cevapları gönder" derse cihaz yeniden aktif olur.
- "Bu cevapları gönder" öncesinde daha yeni cevapların üzerine yazılabileceği uyarısı verilir; eski değerler değişiklik geçmişinde kalır. Yan yana karşılaştırma ekranı yapılmaz. *(öneri, sadeleştirme)*
- Yalnız saha uygulamasını kapsar; form sitesi oturumu etkilenmez.

## Veri güvenliği düzeltmeleri

1. **Açılış:** `sw.js` sayfa açılışında süresiz ağ bekliyor; kısa süre sınırı sonrası cihazdaki kopyayla açılır. (Koddan çıkarım, cihazda denenmedi; "sinyalsizde açılmıyor" şikâyetinin tamamını çözeceği varsayılmaz.)
2. **Fotoğraf gönderimi:** bağlantı gelince, zamanlayıcıyla ve "Şimdi gönder" ile de gönderilir; bugün yalnız Modül G ekranı ve Senkron Merkezi tetikliyor.
3. **Modül G yedekten geri yükleme:** bugün yalnız B/E/H1 geri yükleniyor; madde cevapları da geri yüklenir, var olan kayıt ezilmez.
4. **Fotoğraf yedeği:** gönderilmemiş fotoğraflar yedeğe dahil edilir veya aynı adımda ZIP olarak indirilir (yapıcıya bırakıldı).

## Aşamalar

1. Veri güvenliği düzeltmeleri (veritabanı değişikliği yok)
2. Görünürlük, 24 saat, takip onayı, iptal
3. Tek cihaz

## Kısıtlar

- Depo kuralları `AGENTS.md`: ayrı dal + PR, sürüm dört dosyada, statik test yeşil, canlıya yalnız kullanıcı onayıyla, migration numarası başlarken doğrulanır.
- RLS değişikliği dört persona ile denenir. Proje ücretsiz planda olduğu için Supabase dalı yok; yerel veritabanında denenir.
- Eski sürümde kalan cihazlar yeni sunucu kurallarına çarpabilir; reddedilen işlem cihazda korunmalıdır. Uygulama sürümü sunucu kurallarından önce yayınlanır.
- 09.12 durumu: sunucuda 1 devam eden B/E/H1 kaydı, 0 madde satırı. Kural geçişi için taşınacak veri neredeyse yok.

## Açık (tasarımı durdurmaz)

Supabase ücretsiz planı projeyi duraklatıyor ve otomatik yedek almıyor (09.12'de duraklatılmış bulundu, kullanıcı açtı). Gerçek denetim kullanımı başlamadan ücretli plan veya düzenli dış yedek kararı gerekir.

## Yapıcıya bırakılan

Tablo/kolon adları, aktif cihazın sunucuda nasıl doğrulanacağı, çakışma ve talep ekranlarının yerleşimi, açılış süre sınırının değeri.
