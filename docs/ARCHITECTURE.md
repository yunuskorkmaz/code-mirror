# code-mirror — Mimari

## Amaç

Terminal tabanlı AI ajanlarını (öncelikle Claude Code) **kesintisiz** yönetebilecek bir çalışma
ortamı. Uzaktan terminal paylaşımı bir araç, amaç değil.

Somut senaryo: Windows makinede bir Claude Code oturumu başlar. Kullanıcı masasından kalkar.
Telefondan aynı oturuma bağlanır, ne yapıldığını görür, Claude'un sorduğu izin sorusunu
cevaplar, yeni talimat verir. Oturum bir an bile duraksamaz.

## Problem

- Claude Code kullanıcının terminalinin içinde çalışır; kullanıcı gidince oturum takip edilemez.
- Claude onay istediğinde uzaktan cevap verilemez.
- Windows'ta tmux benzeri oturum paylaşımı yoktur.
- Uzak masaüstü çözümleri bu iş için fazla ağırdır.

## Temel Prensipler

### 1. Bridge terminale sonradan bağlanmaz, terminali oluşturur

Windows'ta çalışan bir ConPTY oturumuna sonradan attach olmak güvenilir değildir — işletim
sistemi yabancı bir konsolu evlat edinmek için sağlam bir yol sunmaz.

Bu yüzden mevcut terminali paylaşmaya çalışmayız. Kullanıcı Claude Code'u doğrudan değil,
Bridge üzerinden başlatır. Bridge yeni bir ConPTY açar ve ajanı onun içinde çalıştırır.
Tüm giriş/çıkış akışı en baştan Bridge'in kontrolündedir.

**Sonuç:** `claude` komutunu doğrudan çalıştırdığın bir oturum bu sisteme dahil edilemez.
Kabul edilen maliyet budur ve tasarımın en kritik kararıdır.

### 2. Session, process'ten daha önemli bir kavramdır

Process sadece çalışan programdır. Session çalışan **çalışma ortamıdır**:

- ajan process'i ve ConPTY'si
- otoritatif terminal ekran durumu
- pencere boyutu ve boyut politikası
- çalışma dizini
- bağlı istemciler
- yaşam döngüsü bilgisi

İstemci process'e değil Session'a bağlanır. Aynı Session'a aynı anda N istemci bağlanabilir.

### 3. İstemci hiçbir zaman Session'ın sahibi değildir

Hiç istemci bağlı olmasa bile Session çalışır. Telefon kapanır, tarayıcı kapanır, ağ kopar —
Session etkilenmez. Yerel kullanıcı da ayrıcalıklı değildir; o da sadece bir istemcidir.

### 4. Görsel akış ile olay akışı ayrı kanallardır

Terminal çıktısı **görüntülemek** içindir. "Claude onay bekliyor", "bash çalıştırılıyor",
"dosya düzenlendi" gibi anlamlı olaylar terminal çıktısından **türetilmez**.

Gerekçe: ANSI ekran akışını parse etmek kırılgandır — TUI her sürümde değişir, spinner'lar ve
kısmi frame'ler araya girer, tek bir metin güncellemesi parser'ı bozar. Aynı bilgi çok daha
sağlam iki kaynaktan gelir:

- `~/.claude/projects/<proje>/<session-id>.jsonl` — yapılandırılmış transcript, tool call'lar dahil
- Claude Code **hooks** (`PreToolUse`, `Notification`, `Stop`) — durumu doğrudan bildirir

Bu yüzden olay katmanı ayrı bir besleme olarak tasarlanır, ekran scrape edilmez.

## Katmanlar

```
İstemciler        tarayıcı (xterm.js) · terminal (code-mirror attach) · [ileride] mobil
                                    │  WebSocket
Bridge (daemon)   HTTP + WS  ·  Registry  ·  Session
                                    │
Ekran modeli      @xterm/headless — otoritatif ekran durumu
                                    │
Terminal katmanı  ConPTY (node-pty)
                                    │
AI ajanı          claude.exe (veya herhangi bir terminal tabanlı ajan)
```

## Kaçınılmaz Kararlar

Aşağıdakiler "sonra düşünürüz" denemeyecek kararlardır; her biri için verilen cevap ve gerekçe.

### Boyut çakışması

İki istemci farklı boyutta bağlıysa PTY kaç sütun olacak?

**Karar: varsayılan `latest` — tmux'un `window-size latest` davranışı.** Session, o an
*kullanılan* istemcinin şeklini alır. Bağlanmak, yazmak ve pencere boyutunu bildirmek
"kullanıyorum" demektir; en son bunu yapan istemci session'ın şeklini belirler. Telefonu
elinize aldığınızda session telefon şeklinde olur, masaüstünde bir tuşa bastığınızda geri gelir.

Üç politika var ve hepsi `Session` içinde yaşar:

| politika | davranış |
| --- | --- |
| `latest` (varsayılan) | son kullanılan istemcinin şekli |
| `smallest` | tmux'un varsayılanı: bağlı her istemcinin sığacağı en küçük boyut (eski `--follow`) |
| `pinned` | oluşturulurken verilen boyut, kim bağlanırsa bağlansın |

Daha önceki varsayılan `pinned` idi ve tek istemci kaldığında istemci kendi şeklini
*kendisi* talep ederdi. Bu, boyut mantığının yarısını `attach.js`'e yarısını `web/app.js`'e
koyuyordu; iki istemci aynı anda bunu yapınca PTY'yi sırayla yeniden şekillendirip
duruyorlardı. Şimdi istemci yalnızca **kendi geometrisini bildirir** (`resize` frame'i),
kararı session verir.

Bunun iki sonucu, ikisi de kasıtlı:

- İstemci `resize`'ı yalnızca *pencere değiştiğinde* gönderir; session'ın şekli değiştiğinde
  değil. Aksi halde her `resized` frame'i istemciyi kendi şeklini geri istemeye kışkırtır ve
  iki istemci sonsuza dek çekişir. `web/app.js` içinde `reportGrid()` bu yüzden `layout()`'tan
  değil, `applyViewport()`/`setMode()`'dan çağrılır.
- Salt-okunur istemci hiçbir politikada şekil belirlemez, `refusalFor()`'un açık resize için
  uyguladığı kuralın örtük hali. Geometri bildirmeyen istemci (`attach --keep-size`) de öyle.

Elle boyut vermek (`code-mirror resize`, web'deki "size" düğmesi, `setsize` frame'i) session'ı
`pinned`'e geçirir — tmux'ta `resize-window`'un `window-size`'a yaptığının aynısı. Bir boyutu
sabitlemek ile "kim yazıyorsa onu takip et" birbiriyle çelişen iki talimattır.

### Geç bağlanan istemcinin ekranı

Ham çıktı geçmişini yeni bir terminale basmak yetmez — TUI bir frame'in ortasındaysa sonuç
çöp ekrandır.

**Karar: sunucu tarafında otoritatif ekran modeli.** Session, PTY'den gelen her byte'ı
`@xterm/headless` örneğine de besler. Yeni istemci bağlandığında `SerializeAddon.serialize()`
ile ekranın tam durumu (imleç, renkler, scrollback dahil) ANSI olarak üretilip tek seferde
gönderilir. Bağlanma anı diğer istemcileri hiç etkilemez.

Reddedilen alternatif: ham ring buffer replay + PTY'yi 1 sütun sarsıp TUI'yi yeniden çizdirmek.
Çalışır ama bağlı olan herkesin ekranını titretir ve büyük geçmişte yavaştır.

### Eşzamanlı yazma

İki istemci aynı anda yazarsa byte'lar satır ortasında iç içe geçer. Bu, tek bir PTY'de
kaçınılmazdır.

**Karar:** engellenmez, görünür kılınır. Bağlı istemci sayısı ve son yazan istemci tüm
istemcilere yayınlanır. Yazma kilidi ilerideki bir faza bırakılmıştır.

### Bağlantı kopması

Mobil bağlantı sürekli düşer (ekran kilidi, hücresel↔wifi geçişi). İstemci tarafı bunu
normal kabul etmelidir.

**Karar:** web istemcisi üstel geri çekilmeli otomatik reconnect yapar. Yeniden bağlanma
ekran snapshot'ı ile başladığı için kaçırılan çıktı sorun değildir.

### Dayanıklılık

Bridge ölürse tüm Session'lar ölür. "Kesintisiz" iddiası ilk yeniden başlatmada çökmesin diye
daemon'un kullanıcı oturumundan bağımsız yaşaması gerekir.

**Karar:** `code-mirror autostart` komutu daemon'u logon'da başlayan bir Windows Scheduled
Task olarak kurar. Bu, tmux server'ının Linux'taki dayanıklılığının Windows karşılığıdır.

Süreç düzeyinde daha güçlü bir dayanıklılık (daemon çökse bile PTY'nin yaşaması) Windows'ta
pratik değildir; kabul edilen sınırdır.

### Kimlik doğrulama

Daemon varsayılan olarak `127.0.0.1`'e bind edilir ve uzak erişim SSH tüneli üzerinden yapılır.
Bu kurulumda porta ulaşabilen zaten makinede oturum açmış demektir.

**Karar: varsayılan olarak auth yok.** Loopback dışına bind edildiğinde kullanılmak üzere
opsiyonel `--token` bayrağı bulunur. Token verilmediyse hiçbir istemci token sormaz.

## Genişletilebilirlik

Terminal katmanı zaten ajandan bağımsızdır — orası sadece `argv`'dir. Claude Code ile başka bir
ajan arasındaki fark ConPTY'de değil, **olay çıkarımındadır**.

Bu yüzden Adapter kavramı terminal katmanına değil **olay katmanına** aittir. Terminal katmanına
Adapter koymak boş bir soyutlama olurdu. Adapter'lar, Faz 2'de olay beslemesi eklendiğinde
hayata geçer.

## Yol Haritası

**Faz 1 — Ayna (tamamlandı)**
Session yönetimi, ConPTY sahipliği, çok istemcili çift yönlü ayna, ekran snapshot'ı,
tarayıcı + terminal istemcileri, logon autostart.

**Faz 2 — Olaylar (tamamlandı)**
JSONL transcript takibi ve Claude Code hooks üzerinden yapılandırılmış olay akışı.
Ajan başına Adapter (`src/adapters/`). "Onay bekleniyor" durumu arayüzde ayrı gösteriliyor.

Bu fazda öğrenilen iki şey mimariye geri işlendi:

- **Türetilen durum, nasıl türetildiğini söylemek zorundadır.** Hook varsa durum *gözlemdir*;
  yoksa `idle` yalnızca sessizlikten yapılan bir *tahmindir*. `state.source` ve `inferred`
  alanları bunu taşır, arayüz de bunu gösterir. Sezgiyi olgu gibi sunmamak, olay katmanının
  var oluş sebebidir.
- **Transcript keşfi oluşturulma zamanına bakar.** Kullanıcının kendi başlattığı bir Claude Code
  oturumu aynı proje dizininde yaşar ve sürekli yazıldığı için `mtime`'a göre hep "en taze"
  görünür. Ayrım oluşturulma zamanıyla yapılır; ayrıca aynı dosyaya iki feed kilitlenemez.

**Faz 3 — Bildirim ve erişim denetimi (tamamlandı)**
Web Push bildirimleri (VAPID, service worker, kalıcı abonelikler), salt-okunur istemciler,
münhasır yazma kilidi, bildirimden oturuma sıçrama.

Kararlar:

- **Bildirim yalnızca `awaiting-input`'a *geçişte* atılır**, durumun kendisinde değil. Aynı hook
  tekrarlandığında yeniden bildirim gitmez; tek soru için iki kez titreyen telefon, susturulan
  telefondur.
- **Salt-okunur sunucu tarafında zorlanır.** İstemci kendi arayüzünü düzenleyerek yetki
  yükseltemez; bayt PTY'ye hiç ulaşmaz.
- **Kilit sahibiyle birlikte ölür.** Sahibinden uzun yaşayan bir kilit, kimsenin yazamadığı bir
  oturum bırakırdı.
- **Bildirim harici bir servisten geçmez.** VAPID anahtarları daemon'da üretilir; dışarı çıkan tek
  şey tarayıcının kendi push servisinin ilettiği şifreli yüktür. Karşılığında güvenli bağlam
  gerekir — SSH tüneli üzerinden localhost bunu sağlar, çıplak LAN IP'si sağlamaz.

**Faz 4 — Mobil birinci sınıf istemci + zengin UI (kısmen tamamlandı)**

Tamamlandı: tool kullanım geçmişi paneli, mobil tuş katmanı (yapışkan modifier'lar ve
kombinasyonlar), klavyeden kaçınan yerleşim, dokunarak imleç taşıma.

Kararlar:

- **Tuş kodlaması ayrı bir modülde** (`web/keys.js`). `Ctrl+←` = `\x1b[1;5D`; bu, `\x1b[D`'nin
  önüne bir şey eklenmiş hali *değildir*, başka bir dizidir. Tarayıcıdan ayrıldığı için Node'da
  gerçekten test edilebiliyor.
- **Yerleşim `visualViewport` ile sürülür.** Yazılım klavyesi pencereyi küçültmez, görsel
  viewport'u küçültür. Normal akışa güvenmek, terminali ve tuş çubuğunu klavyenin altında bırakır.
- **İki görüntü modu.** `fit` tüm ızgarayı sığdırır; `read` okunur fontu korur ve panlar. Telefon
  viewport'undan klavyeyi çıkarınca sığdırma metni okunmaz hale getirdiği için klavye açılınca
  otomatik `read`'e geçilir.
- **Dokunma, xterm'in mouse işlemesini bastırmak zorundadır.** Ajan TUI'leri mouse reporting'i
  açar (Claude Code `activeProtocol: "ANY"` bildiriyor), dolayısıyla dokunma uygulamanın hiçbir şey
  yapmadığı bir mouse olayı olarak yutulur ve imleç kıpırdamaz. Mouse moduna *bakarak* karar vermek
  bu özelliği sessizce ölü bırakırdı.
- **İmleçten uzak dokunmalar reddedilir.** Geçmişi olan bir prompt'ta arka arkaya yukarı ok, imleç
  hareketi değil; önceki komutu geri çağırıp taslağı siler.

Kalan: zaman damgalı kayıt ve replay, dosya değişikliklerinin canlı gösterimi,
MCP entegrasyonlarının görselleştirilmesi.
