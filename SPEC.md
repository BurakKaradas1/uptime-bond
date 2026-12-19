# Ortak teknik anlaşma

Herkes aynı anda çalışabilsin diye parçaların birbiriyle nasıl konuştuğu burada yazar. Buradaki bir adı veya biçimi değiştirmek isteyen önce issue açar; değişiklik diğerlerinin kodunu bozar.

**Tek cümle:** Hizmet çökerse firmanın kilitlediği teminattan müşterilere otomatik ödeme yapılır.

## Akış

1. Firma teminatı kilitler.
2. Seyirci QR okutur, telefonunda geçici cüzdan oluşur, kaydı sunucu zincire yazar.
3. Seyirci telefondan sipariş verir, siparişi perdede görünür.
4. Sipariş sistemi kapatılır.
5. Üç gözcü test siparişi vererek kontrol eder. İkisi "çöktü" derse karar çıkar.
6. Kayıtlı herkese teminattan ödeme yapılır, kafe adları perdede akar.

## Programlar

| Program | Klasör | Port | Görevi |
|---|---|---|---|
| Kayıt sunucusu | `services/server.mjs` | 8787 | Kayıt, canlı bilgi, zincire yazma, ödeme döngüsü |
| Sipariş sistemi | `services/orders.mjs` | 8788 | Menü ve sipariş. Kapatılan program budur |
| Kumanda | `services/control.mjs` | 8789 | Sipariş sistemini gerçekten durdurur ve başlatır |
| Gözcü | `services/watcher.mjs` | yok | Kontrol eder, zincirde oy verir. Üç kopya çalışır |
| Telefon sayfası | `screens/phone/` → `docs/` | yok | GitHub Pages |
| Perde | `screens/stage/` | 8787 `/stage/` | Büyük ekran, sahne bilgisayarında açılır |
| Kontrat | `contracts/` | yok | Arayüzü: `contracts/src/IUptimeBond.sol` |

## Ağ

Monad testnet, chain ID `10143`. Adresler `deployments.json` dosyasından okunur:

```json
{
  "rehearsal": { "chainId": 10143, "uptimeBond": "0x...", "block": 0, "witnessLog": "0x..." },
  "stage":     { "chainId": 10143, "uptimeBond": "0x...", "block": 0, "witnessLog": "0x..." }
}
```

`witnessLog` isteğe bağlıdır ve yalnız aynı kayıttaki `uptimeBond` için geçerlidir (salon tanığı, #11). `scripts/deploy-witness-log.ts` ekler; yeni `UptimeBond` kurulunca alan silinir, çünkü kesinti numaraları her kontratta 1'den başlar.

`BOND_ENV=rehearsal` veya `BOND_ENV=stage` hangisinin kullanılacağını seçer. Belirtilmezse program hata verip durur.
RPC adresi `RPC_URL` ile verilir. Resmi RPC `https://testnet-rpc.monad.xyz` saniyede 20 istekle sınırlıdır. Yedek: `https://rpc.ankr.com/monad_testnet`.

## Telefon ayarı: `docs/config.json`

```json
{ "api": "https://kayit-tuneli", "orders": "https://siparis-tuneli" }
```

Tünel adresleri gün içinde değişebilir. Sayfa bu dosyayı düzenli yeniden okur.

## Kayıt sunucusu

**Hazır:** `POST /register`, `GET /me?address=`, `GET /health`. Ayrıntısı kodda ve testlerinde.

**Yapılacak:** `GET /state`. Perde ve telefonlar 2 saniyede bir okur. Bilinmeyen değer `null` olur, uydurma sayı yazılmaz.

```json
{
  "env": "stage",
  "service": "up",
  "bond": { "amount": "3.0", "lockUntil": 1797700000 },
  "registered": { "count": 47, "onchain": 45, "capacity": 150 },
  "outage": {
    "id": 1,
    "status": "open",
    "votes": [{ "watcher": 1, "isDown": true, "tx": "0x..." }],
    "customers": 45,
    "paid": 30,
    "amountEach": "0.01",
    "detectMs": 3200,
    "payoutMs": null
  },
  "feed": [{ "seq": 12, "type": "paid", "name": "Mavi Fincan 12", "amount": "0.01", "tx": "0x...", "at": 1797700000000 }]
}
```

- `service`: `up`, `down`, `unknown`.
- `outage`: kesinti hiç olmadıysa `null`. `status`: `open`, `down`, `rejected`, `expired`, `recovered`.
- `feed`: son 50 olay. `type`: `joined`, `order`, `paid`, `failed`.
- `detectMs`: düğmeden karara. `payoutMs`: karardan son ödemeye, zincirdeki gerçek ödemelerden hesaplanır.

`GET /me` ödeme gelince şunu da döner: `"payment": { "amount": "0.01", "tx": "0x..." }`.

`POST /watcher-log` gözcünün kontrol kayıtlarını alır:

```json
{ "watcher": "0x...", "checks": [{ "orderId": "...", "at": 1797700000000, "ok": true, "reason": null }], "signature": "0x..." }
```

İmzalanan metin, `checks` alanının `JSON.stringify` çıktısıdır. Perde sunucusu test siparişlerini bu `orderId` değerleriyle ayıklar.

## Sipariş sistemi

- `GET /menu` → `[{ "id": "filtre", "name": "Filtre kahve", "price": 90 }]` (örnek menü)
- `POST /orders` `{ "orderId": "<rastgele uuid>", "cafe": "Mavi Fincan 12", "item": "filtre" }` → `200 { "orderId": "<aynı uuid>", "status": "accepted" }`
- `GET /orders/recent` → son 100 sipariş, `at` zamanıyla

Cevaptaki `orderId` gönderilenle aynı değilse kontrol başarısızdır. Sipariş sistemi hangi siparişin test olduğunu bilmez.

## Gözcü

- Saniyede bir sipariş verir, 3 saniyede cevap gelmezse başarısız sayar. Üst üste 2 başarısızlıktan sonra "çöktü" oyu verir.
- Oy vermeden önce kendi internetini iki bağımsız adresle kontrol eder. İnterneti sorunluysa oy vermez.
- Zinciri her saniye sorgulamaz.
- "Çöktü" kararından sonra üst üste 3 başarılı kontrolde `confirmRecovery` çağırır.

## Gizli bilgiler

`.env` içinde durur, depoya girmez: `PRIVATE_KEY`, `RPC_URL`, `CONTROL_TOKEN`. Yalnız test için açılmış cüzdan kullanılır. Anahtar issue'ya, PR'a, sohbete veya yapay zekaya yazılmaz.
