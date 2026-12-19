# Nasıl çalışıyoruz

`main` her zaman çalışan haldir. Her iş bir issue ile başlar, bir PR ile biter.

## Adımlar

1. Sana atanan issue'yu oku. "Dokunulacak yerler" dışındaki dosyaları değiştirme.
2. Güncel `main` üzerinden dal aç:
   ```sh
   git switch main && git pull
   git switch -c 12-gozcu-programi
   ```
   Dal adı: `<issue no>-<kısa-ad>`.
3. Küçük commit'ler at. Mesaj İngilizce ve emir kipinde: `Add watcher health check`.
4. Göndermeden önce `npm test` çalıştır.
5. Dalı gönder, PR aç:
   ```sh
   git push -u origin HEAD
   gh pr create --fill-first
   ```
   Açıklamaya `Closes #12` yaz; PR birleşince issue kendiliğinden kapanır.
6. Otomatik test yeşil olunca ve bir kişi onaylayınca birleştir (**Squash and merge**).

## Kurallar

- Bir PR bir issue çözer. Büyürse böl.
- 30 dakikadan uzun takılırsan issue'ya yaz, bekleme.
- [SPEC.md](SPEC.md) içindeki adları ve biçimleri tek başına değiştirme.
- `docs/app.js` derlenen dosyadır, elle düzenleme. `screens/phone/` değişince `npm run build:phone` çalıştır ve çıktıyı da ekle.
- Kod bugün burada yazılır. Eski projelerden kod kopyalanmaz.
- Gizli anahtar hiçbir yere yazılmaz. Yanlışlıkla gönderdiysen hemen haber ver; o cüzdan artık kullanılmaz.

## Bozulmaması gerekenler

Bunlar değişirse seyircinin kaydı kaybolur:

- Telefon sayfasının adresi: `https://burakkaradas1.github.io/uptime-bond/`
- `uptime-bond-key` adı ve `screens/phone/app.js` içindeki cüzdan saklama kodu
- `screens/phone/message.js` içindeki imza metni
