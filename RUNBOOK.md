# Prova ve video çekimi

Sahnede anlatım yok; 90 saniyelik video çekilip gönderilir (karar: 19 Aralık, 13:03). Bu belge, çekimde sistemin sürprizsiz çalışması için ne yapılacağını sırasıyla yazar.

Bu belgedeki komutlar #26 (zincir ve ödeme), #27 (canlı durum) ve #29 (cüzdanlar) birleşmiş haldeki `main` içindir.

## Bilgisayarlar ve roller

| Bilgisayar | Ne çalışır | İnternet |
|---|---|---|
| **Sunucu** | Kumanda (sipariş sistemini o başlatır), kayıt sunucusu, iki tünel | Telefon interneti. Salon ağı tüneli kesiyor |
| **Sahne** | Perde: tarayıcıda `<kayıt tüneli>/stage/`, tam ekran | Herhangi biri |
| **Gözcü 1, 2, 3** | Birer `services/watcher.mjs` | Üç **ayrı** internet: üç ayrı telefon veya ev ağı. İkisi aynı ağda olursa bir ağ sorunu iki oy olur |
| **Yedek** | Gerekirse `services/pay.mjs` | Sunucudan farklı bir ağ |

Bir kişi bilgisayarları açar, bir kişi telefonla çeker, bir kişi kumandayı kullanır.

## Dosyalar ve anahtarlar

Anahtarlar sohbete, issue'ya, PR'a veya yapay zekaya yazılmaz. Dosyalar elden (USB bellek) verilir.

- `contracts/scripts/new-wallets.mjs` cüzdanları `contracts/.env*` dosyalarına yazar.
- **Sunucu:** `contracts/.env.server` içeriği repo kökündeki `.env` dosyasına konur. Programlar yalnız kökteki `.env` dosyasını okur. Ek satırlar:
  - `CONTROL_TOKEN=` en az 16 karakter, kumanda için.
  - `ORDERS_URL=http://127.0.0.1:8788`
- **Gözcü N:** `contracts/.env.watcher-N` dosyası o bilgisayarda iki yere konur:
  - Kökteki `.env`: `watcher.mjs` bunu okur. Ek satırlar: `ORDERS_URL=<sipariş tüneli>`, `SERVER_URL=<kayıt tüneli>`.
  - `contracts/.env`: gözcü kaydı (`register-watcher.ts`) Hardhat ile çalışır ve anahtarı yalnız buradan okur.
  - Dosyada `BOND_ENV=rehearsal` yazar. Sahne için her komutun başına `BOND_ENV=stage` eklenir. Komut satırındaki değer dosyadakinin önüne geçer.
- **Yedek ödeme:** firma cüzdanı (`contracts/.env`) kullanılır. Sunucunun ve çalışan gözcülerin cüzdanı kullanılmaz, yoksa işlem numaraları çakışır.
- `RPC_URL`: resmi RPC (`https://testnet-rpc.monad.xyz`) salonda "Too Many Requests" verdi (#5). Sunucu ile gözcüler farklı RPC kullansın, Ankr yedekte dursun: `https://rpc.ankr.com/monad_testnet`.

## Bir kez yapılacaklar

### Sahne kontratı

Çekim `stage` kontratıyla yapılır. Prova kontratıyla aynı komutlar, `BOND_ENV=stage` ile (`contracts/` içinde, firma cüzdanıyla):

```sh
BOND_ENV=stage npx hardhat run scripts/deploy.ts --network monadTestnet
BOND_ENV=stage BOND_AMOUNT=<MON> LOCK_HOURS=<saat> npx hardhat run scripts/fund.ts --network monadTestnet
BOND_ENV=stage npx hardhat run scripts/verify.ts --network monadTestnet
```

Sonra her gözcü kendi bilgisayarında, `contracts/` içinde (anahtar `contracts/.env` dosyasında olmalı, yukarıya bak):

```sh
BOND_ENV=stage npx hardhat run scripts/register-watcher.ts --network monadTestnet
```

- Kilit süresi çekimin bitişinden en az birkaç saat sonrasına kadar sürmeli. Gözcü kaydı teminat yatırılmadan yapılamaz.
- `deployments.json` içindeki `stage` kaydı commit edilir.
- Kontrat explorer'da doğrulanmış olmalı. Videoda gösterilen işlemler explorer'da aynı görünür.

### MON

#5'teki ölçüme göre 150 kişilik kayıt yaklaşık 0,73 MON, her 150 kişilik ödeme yaklaşık 0,69 MON gaz tutar; bunu sunucu öder. Çekimden önce:

```sh
BOND_ENV=stage npx hardhat run scripts/status.ts --network monadTestnet
```

- Sunucuda en az bir tam kayıt + bir tam ödeme + pay kalacak kadar MON.
- Teminat kişi sayısı × kişi başı ödemeye yetiyor.
- Her gözcüde oy ve `confirmRecovery` için MON.

### Sunucu bilgisayarı

- Prizde.
- Uyku ve ekran kapanması kapalı (Windows: Ayarlar → Sistem → Güç → "Hiçbir zaman").
- Otomatik güncelleme o gün için durdurulmuş.
- Telefon internetine bağlı.

## Çekim sırası

Her adımın sonunda yazan şey görülmeden sonrakine geçilmez.

1. **Sunucu: kumanda.** `node services/control.mjs` → "control ready on 8789". Kumanda sipariş sistemini de başlatır. Tarayıcıda `http://127.0.0.1:8789/?key=<CONTROL_TOKEN>` → durum "açık".
2. **Sunucu: kayıt sunucusu.** Kayıt dosyası sahneye ayrı olmalı, yoksa sunucu prova kayıtlarını sahne kontratına da yazar:
   ```sh
   BOND_ENV=stage DATA_FILE=data/registrations-stage.json WATCHER_LOG_DIR=data/watcher-logs-stage npm run server
   ```
   → "server ready on 8787" ve "writing to stage contract 0x…" satırındaki adres `deployments.json` ile aynı.
3. **Sunucu: iki tünel.** Biri 8787 (kayıt), biri 8788 (sipariş). Adresler yazılır.
4. **`docs/config.json`** iki tünel adresiyle güncellenip `main`'e gönderilir (PR ile). GitHub Pages güncellenince `https://burakkaradas1.github.io/uptime-bond/config.json` yeni adresleri gösterir.
5. **Gözcüler.** Her biri kökteki `.env` içine iki tünel adresini yazar ve çalıştırır:
   ```sh
   BOND_ENV=stage node services/watcher.mjs
   ```
   → "watcher 0x… on stage" (adres `deployments.json` içindeki `stage` ile aynı), ardından "check ok". "on rehearsal" yazıyorsa durdurulur: `BOND_ENV=stage` eksik.
6. **Sahne.** `<kayıt tüneli>/stage/` tam ekran. Üç gözcü kutusu dolu, servis "açık".
7. **Bekleme.** Gözcüler en az **5 dakika** çalışır; kesinti raporu önceki 5 dakikayı ister. Saat yazılır.
8. **Telefonlar.** QR okutulur. Her telefonda "Güvence altındasın" görünene kadar beklenir (kayıt zincirde). Perdede kayıt sayısı ve `onchain` sayısı eşitlenir.
9. **Sipariş.** Birkaç telefondan sipariş verilir. Perdeye 6-7 saniye sonra çıkar (gözcü kayıtları beklenir). Test siparişleri perdeye çıkmamalı.
10. **Kapatma.** Kumandada "Servisi kapat". Gözcüler oy verir, perdede karar ve ödemeler akar. Telefonlarda ödeme görünür.
11. **Açma.** Kumandada "Yeniden aç". Gözcüler `confirmRecovery` çağırır, perdede "düzeldi".
12. **Sonra.** `<kayıt tüneli>/state` çıktısı kaydedilir (`detectMs`, `payoutMs`). Explorer'da oy ve ödeme işlemleri açılıp videodakilerle karşılaştırılır.

## Bir şey bozulursa

| Ne oldu | Ne yapılır |
|---|---|
| Sunucunun interneti koptu | Sunucu durmaz; bağlantı gelince kaldığı yerden sürer. Tünel adresi değiştiyse 3-4. adımlar tekrar |
| Sunucu çöktü | Aynı komutla yeniden başlatılır (2. adım). Yarım kayıt ve ödeme kontrattan okunarak sürer |
| Sunucu açılamıyor, ödeme sürüyor | Yedek bilgisayarda, firma cüzdanıyla: `BOND_ENV=stage node services/pay.mjs`. "nothing left to pay" görülene kadar. Kimse iki kez ödenmez, sırayı kontrat tutar |
| "server could not listen on 8787" | Sunucunun başka bir kopyası açık. İkinci kopya işlem göndermez; açık olan kullanılır |
| RPC "Too Many Requests" | `RPC_URL` yedek adrese çevrilir, program yeniden başlatılır |
| Bir gözcü "bağlantım yok" diyor | O gözcünün interneti sorunlu, oy vermez. Diğer ikisi karar verebilir. İnternet değiştirilir |
| İşlem takıldı | Sunucu aynı numarayla, ücreti %20 artırarak yeniden gönderir. Logda bu görülür, beklenir |
| Kumandaya ulaşılamıyor | Kumanda yalnız sunucu bilgisayarından açılır (`127.0.0.1`) |

Yedek ödeme komutu provada en az bir kez denenir: sunucu ödeme sırasında kapatılır, `pay.mjs` ödemeyi bitirir.

## Videoda doğru olmayan bir şey gösterilmez

- Prova kayıtları ve ekip telefonları videoda gerçek seyirci gibi gösterilmez. Ekranda ekip telefonları görünüyorsa altyazı bunu söyler.
- Perdedeki sayılar `/state` çıktısından gelir. Bilinmeyen değer boş kalır; sonradan eklenmez.
- Gösterilen işlem bağlantıları sahne kontratına aittir ve explorer'da açılır.

## Prova kontrol listesi

Prova kontratı (`BOND_ENV=rehearsal`), ayrı bir sipariş sistemi ve az kişiyle. Üç prova üst üste hatasız olunca bitti sayılır.

| | Prova 1 | Prova 2 | Prova 3 |
|---|---|---|---|
| Tarih, saat | | | |
| Gözcülerin internetleri | | | |
| Kayıt sayısı / `onchain` | | | |
| Test siparişi perdeye çıktı mı | | | |
| `detectMs` (düğmeden karara) | | | |
| `payoutMs` (karardan son ödemeye) | | | |
| Ödenen / müşteri | | | |
| Yedek ödeme denendi mi | | | |
| Hata | | | |

Henüz prova yapılmadı; ölçülen süreler buraya ve #12'ye yazılır.
