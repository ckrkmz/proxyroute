# ProxyRoute

ProxyRoute, kendi sunucunuzda çalıştırabileceğiniz bir yapay zeka yönlendirme ağ geçidi ve yönetim panelidir. Sağlayıcı hesaplarını bağlayabilir, istekleri ortak bir API üzerinden yönlendirebilir, erişimi ve kullanımı yerel olarak yönetebilirsiniz.

![ProxyRoute paneli](docs/images/readme/dashboard.png)

Claude Code, Codex, Cursor ve Cline gibi istemciler, her sağlayıcı bağlantısını ayrı yönetmek yerine ağ geçidini kullanacak şekilde yapılandırılabilir. Panel hesap sağlığını, erişim politikasını ve kullanımı operatöre gösterir.

## İçerik

- Sağlayıcı bağlantıları, model yönlendirme ve OpenAI uyumlu `/v1` ağ geçidi.
- Alan adı veya genel IPv4 adresi üzerinde, otomatik HTTPS ile tek komutla ekip sunucusu.
- Sağlayıcı kimlik bilgilerini ve ağ geçidi anahtarlarını şifreli tutan SQLite veritabanı.
- İsteğe bağlı iki adımlı doğrulama ile panel girişi, SSO (OIDC ve SAML), roller, oturum iptali ve CSRF kontrolleri.
- Panel değişikliklerinin denetim günlüğü ve kurulumu gözden geçiren Security Center.
- Anahtar bazında bütçe, hız ve eşzamanlılık sınırları, son kullanma tarihi ve Daybreak Blue erişim anahtarları.
- Kullanım analizi, canlı rotalar ve bildirimler; üst sağlayıcı URL günlüklerinde sorgu dizgeleri yer almaz.
- Geri dönüş destekli imzalı sürüm güncellemeleri, şifreli yedekler ve Linux servis güçlendirme araçları.

## Özellikler

### Canlı görünürlük

![Canlı rotalar](docs/images/readme/live-routes.png)

- Live Routes, devam eden etkinliği hesap, model, istemci ve oturum üzerinden gösterir.
- Paneldeki sağlık ve son istek görünümleri başarısız trafiğin belirlenmesine yardımcı olur.
- Sağlayıcı uyarı rozeti, kimlik bilgileri süresi dolan veya testi başarısız olan bağlantıları vurgular.
- İstek korelasyonu ağ geçidi etkinliğini günlükler ve üst sağlayıcı denemeleriyle ilişkilendirir. Bkz. [istek korelasyonu](docs/architecture/request-correlation.md).

Live Routes küme genelinde değil, süreç yerelinde çalışır. İstem ve yanıt gövdelerini veya ham ağ geçidi anahtarlarını değil, istek üst verilerini kaydeder. Bkz. [Live Routes](docs/architecture/live-routes.md).

### Kullanım ve kotalar

![Kullanım ayrıntıları](docs/images/readme/usage-details.png)

- İstekleri, tokenları, tahmini maliyetleri ve gecikmeleri inceleyin; kullanım analizini CSV veya JSON olarak dışa aktarın.
- Fiyatlandırma verileri önbelleğe alınmış token ücretlerini ve models.dev kaynaklı bir anlık görüntüyü içerir. Tahminler sağlayıcı faturasının yerine geçmez; bkz. [kullanım analizi](docs/architecture/usage-analytics.md).
- Abonelik kotalarını izleyebilir ve sağlayıcı kullanım pencereleri için isteğe bağlı otomatik ping kullanabilirsiniz.
- **Süresi dolan sıfırlama haklarını otomatik kullanma:** Codex ve Claude hesaplarındaki limit sıfırlama hakları kullanılmazsa yanar. Kota izleyicide **Otomatik sıfırlama** açıldığında ProxyRoute hakkı bitişinden 5 dakika önce kullanır. Tüm hesaplar için veya hesap bazında açılabilir; süre 2 ile 60 dakika arasında ayarlanabilir. Kullanılan hak geri alınamadığı için varsayılan olarak kapalıdır.

### Anahtarlar ve politikalar

![API anahtarları](docs/images/readme/endpoint-keys.png)

- Anahtara sahip, son kullanma tarihi ve dakika, saat, gün veya ay bazında istek sınırı atayın.
- Token ve maliyet bütçeleri, dakika başına token ve eşzamanlı istek sınırları yapılandırın. Denetimler `/v1` yollarının yanı sıra ağ geçidi takma yollarını da kapsar.
- Anahtarları belirli sağlayıcı bağlantılarıyla sınırlayın veya anahtar bazında sağlayıcıları engelleyin.
- Anahtarlar şifrelenmiş olarak ve HMAC doğrulayıcılarıyla saklanır; panelden ve CLI'dan döndürülebilir. Bkz. [anahtar bağlantıları](docs/architecture/key-connections.md) ve [anahtar döndürme](docs/architecture/key-rotation.md).
- Daybreak Blue ayrı bir erişim programıdır. Blue anahtarları `[1m]` model varyantlarını isteyemez.

### Yönlendirme ve token tasarrufu

![Kombinasyonlar](docs/images/readme/combos.png)

- Kombinasyonlar, yedekleme için sıralı bir model listesini tek ad altında sunar.
- Hesap seçimi round-robin, ağırlıklı ve en az bağlantı stratejilerini destekler.
- Ağ geçidi OpenAI, Claude, Gemini ve sağlayıcı biçimleri arasında çeviri yapar; bkz. [yönlendirme](docs/architecture/routing.md).
- RTK, gürültülü araç çıktılarını azaltabilir. Headroom isteğe bağlı harici bir token tasarrufu servisidir; yan servis kurulumu için [Docker](DOCKER.md) belgesine bakın.

### Yönetim ve güvenlik

- Yönetici ve görüntüleyici rolleri panel yeteneklerini sınırlar. Parolayla girişin yanı sıra SAML ve OIDC desteklenir; parolayla girişte doğrulama uygulaması kodu da istenebilir. Yeni kurulumlarda SSO ile yalnızca SSO yöneticileri ve listelenen kullanıcılar, alan adları veya gruplar giriş yapabilir. SSO'yu 1.1.7'den önce kullanmaya başlayan kurulumlar, siz [erişimi kısıtlayana](docs/ADMINISTRATION.md#dashboard-access-and-sso) kadar kimlik sağlayıcının doğruladığı herkesi kabul etmeyi sürdürür. İlgili SSO ayarları değiştiğinde mevcut oturumlar iptal edilir.
- Paneldeki her değişiklik denetim günlüğüne yazılır ve varsayılan olarak 365 gün saklanır. Kaydedilemeyen değişiklik reddedilir; çıkış yapma, oturum iptali ve servis durdurma çalışmaya devam eder. Olayları journald'a veya bir SIEM aracına kopyalamak için `AUDIT_LOG_STDOUT=true` ayarlayın. Bkz. [denetim kaydı](docs/architecture/log-privacy.md#audit-trail).
- **Profil → Güvenlik → Security Center** giriş, ters proxy, yedek ve güncelleme ayarlarını denetler, gözden geçirilmesi gerekenleri işaretler. Bkz. [Security Center](docs/architecture/security-center.md).
- İstek gövdesi kaydı varsayılan olarak kapalıdır ve süreli hata ayıklama oturumu gerektirir; üst sağlayıcı URL günlükleri sorgu dizgelerini değil yalnızca origin ve yolu içerir. Bkz. [günlük gizliliği](docs/architecture/log-privacy.md).
- Kota, sona erme, sağlayıcı sağlığı ve operasyon uyarıları panel, webhook ve Telegram üzerinden iletilebilir. Bkz. [bildirimler](docs/architecture/notifications.md).
- İletilen istemci IP başlıklarına yalnızca güvenilir proxy üzerinden geldiklerinde güvenilir. Hassas sağlayıcı ve medya isteklerinde SSRF korumaları bulunur.
- Panel varsayılan olarak web analitiği yüklemez ve başka bir sayfaya çerçeve içinde gömülmeyi reddeder.
- Panel İngilizce ve Türkçeyi, aranabilir anahtar listesini ve sağlayıcı bağlantı ayarlarını destekler.


Bildirim kuralları %80 ve %100 anahtar kotası, yaklaşan anahtar sona ermesi, sağlayıcı yeniden kimlik doğrulaması ve erişilebilirliği, yüksek hata oranı, başarısız sağlık kontrolü, kritik disk kullanımı ve başarısız yedekleri kapsar. Teslimat, yapılandırılmış kanallara ve zamanlayıcıya bağlıdır; bağımsız izlemenin yerini almaz.

## Başlangıç

### Tek komutla Linux kurulumu

İlk kurulum için **x86-64 Linux, glibc 2.28+, systemd ve Python 3.9+** gerekir.
Son [kararlı sürümde](https://github.com/ckrkmz/proxyroute/releases/latest) `proxyroute-install.pyz` varsa aşağıdaki komutu güvenilir bir README kopyasından çalıştırın. Arşiv henüz yayımlanmadıysa [kurulum rehberini](docs/INSTALL.md) izleyin.

```bash
(set -eu; d=$(mktemp -d); trap 'rm -f "$d/install.pyz"; rmdir "$d"' EXIT; curl -qfsSL --proto '=https' https://github.com/ckrkmz/proxyroute/releases/latest/download/proxyroute-install.pyz -o "$d/install.pyz"; echo "6222e5979d5af246c075c619cdb909682cae9596e19f72a6955fbf1030e3a66c  $d/install.pyz" | sha256sum -c -; sudo python3 -I "$d/install.pyz")
```

Kurucu Node.js'i, imzalı uygulamayı ve güncelleyiciyi kurar. [Paneli](http://127.0.0.1:20128/dashboard) açın, `sudo cat /opt/proxyroute_data/initial-password` ile ilk parolayı okuyup değiştirin. Uzak sunucuda önce kendi bilgisayarınızdan `ssh -N -L 20128:127.0.0.1:20128 KULLANICI@SUNUCU` çalıştırın. Servis başlangıçta yalnızca yerel erişime açıktır.

### VPS üzerinde ekip sunucusu

Paneli ve API'yi ekibinize tek bir HTTPS adresinden açın. Bir alan adını sunucuya yönlendirin ya da sunucunun genel IPv4 adresini kullanın. Gelen TCP 80 ve 443 portlarına izin verin, 20128'i açmayın. `ai.example.com` yerine kendi adresinizi yazıp çalıştırın:

```bash
(set -eu; d=$(mktemp -d); trap 'rm -f "$d/install.pyz"; rmdir "$d"' EXIT; curl -qfsSL --proto '=https' https://github.com/ckrkmz/proxyroute/releases/latest/download/proxyroute-install.pyz -o "$d/install.pyz"; echo "6222e5979d5af246c075c619cdb909682cae9596e19f72a6955fbf1030e3a66c  $d/install.pyz" | sha256sum -c -; sudo python3 -I "$d/install.pyz" --publish ai.example.com)
```

Komut gerekirse ProxyRoute'u kurar, yönetici parolasını sorar ve kendini yenileyen HTTPS'i ayarlar. Ardından iki adımlı doğrulamayı açın ve her kişi için ayrı bir anahtar oluşturun. İstemciler `https://ai.example.com/v1` adresini kullanır. Zoraxy, Nginx ve diğer vekil sunucular için [ekip sunucusu rehberine](docs/TEAM_SERVER.md) bakın.

### Güncelleme

Güncellemek için kurucuyu tekrar çalıştırmayın. Panelde **Şimdi güncelle** seçeneğini veya sunucuda `sudo update` komutunu kullanın. Docker ve kaynak kurulumları için [ayrı talimatlar](docs/INSTALL.md) geçerlidir.

Güncelleyici, herhangi bir değişiklik yapmadan önce sürüm imzasını doğrular ve veritabanını kopyalar. Yeni sürüm sağlık kontrolünden geçemezse önceki paket yeniden kurulur; şema değiştiyse veritabanı kopyası da geri yüklenir. Bu kopya tam yedek değildir; bkz. [yedekleme ve geri yükleme](docs/OPERATIONS.md#backup-and-restore).

**1.1.1 ile 1.1.6 arasındaki bir sürümle kuranlar:** Sunucudaki güncelleyici kendini yenileyemez ve geri yüklenebilir bir veritabanı kopyası almaz. Standart Linux kurulumunda panel yerine aşağıdaki komutu **bir kez** çalıştırın. Komut güncelleyiciyi yeniler ve son imzalı sürümü kurar. Panelden zaten güncellediyseniz de çalışır. [Ayrıntılar](docs/INSTALL.md#refresh-the-host-updater), [özel Nginx ayarları](docs/INSTALL.md#public-api-limits).

```bash
(set -eu; d=$(mktemp -d); trap 'rm -f "$d/install.pyz"; rmdir "$d"' EXIT; curl -qfsSL --proto '=https' https://github.com/ckrkmz/proxyroute/releases/latest/download/proxyroute-install.pyz -o "$d/install.pyz"; echo "6222e5979d5af246c075c619cdb909682cae9596e19f72a6955fbf1030e3a66c  $d/install.pyz" | sha256sum -c -; sudo python3 -I "$d/install.pyz" --upgrade)
```

### Elle kurulum

Yerleşik SQLite sürücüsü için Node.js 24 ya da en az 22.13 veya 23.4 kullanın. CLI paketi bu sürümleri zorunlu tutar; kaynak paketin asgari sürümü Node.js 20.18.1'dir. SQLite seçenekleri, imzalı sürüm doğrulaması ve servis kurulumu için [kurulum kılavuzuna](docs/INSTALL.md) bakın.

1. İmzalı sürüm arşivini ve sağlama toplamını kurulum kılavuzunda anlatıldığı gibi edinin ve doğrulayın.
2. Doğrulanmış arşivi kurun: `npm install -g --offline --ignore-scripts ./proxyroute-<version>.tgz`.
3. Gizli değerleri ve yazılabilir `DATA_DIR` dizinini yapılandırın, ardından `proxyroute --host 127.0.0.1` komutunu çalıştırın.
4. `http://localhost:20128/dashboard` adresini açın. Ayarlıysa `INITIAL_PASSWORD`, değilse `DATA_DIR` içindeki oluşturulmuş `initial-password` dosyasını kullanarak giriş yapın; istendiğinde parolanızı değiştirin.

Başlatıcı varsayılan olarak tüm ağ arayüzlerini dinler. Servisi erişime açmadan önce erişimi sınırlandırın, güçlü bir `JWT_SECRET` ayarlayın ve [yapılandırmayı](docs/CONFIGURATION.md) inceleyin. Konteyner kurulumu için [Docker](DOCKER.md) belgesine bakın.

### İstemci bağlama

1. Panelde bir sağlayıcı bağlantısı ekleyin.
2. Bir ağ geçidi anahtarı oluşturun; erişim politikasını ve sınırlarını seçin.
3. OpenAI uyumlu istemcinizi `http://localhost:20128/v1` adresine, ekip sunucusunda `https://ai.example.com/v1` adresine yönlendirin ve ağ geçidi anahtarını istemcinin kimlik bilgileri ayarına girin.
4. Yapılandırılmış bir model veya kombinasyon seçin. Kullanımı ve istek ayrıntılarını panelde inceleyin.

Ağ geçidi anahtarları hassastır; bunları issue, günlük veya kabuk geçmişine yazmayın. Sağlayıcı istekleri yapılandırılmış üst servislere gider; sağlayıcı kimlik bilgilerini ve gözlemlenebilirlik sistemlerini koruyun.

### Kaynaktan derleme

Bu deponun çalışma kopyasını edinin ve `main` dalını seçin:

```sh
git clone https://github.com/ckrkmz/proxyroute.git
cd proxyroute
git checkout main
```

Ardından bağımlılıkları kurup derleyin:

```sh
cp .env.example .env
npm ci
npm run build
npm start
```

Başlamadan önce örnek gizli değerleri değiştirin. Kaynak kodun `npm start` komutu açıkça `20127` portunu kullanır; CLI ve konteyner varsayılanı `20128`'dir. Derlenmiş çalışma kopyasından CLI arşivi oluşturmak için `npm run cli:pack` çalıştırın; imzalı sürümler ve doğrulama için [kurulum kılavuzuna](docs/INSTALL.md) bakın.

### Temel ayarlar

| Ayar | Amaç |
| --- | --- |
| `INITIAL_PASSWORD` | İsteğe bağlı ilk panel parolası; yoksa `DATA_DIR` içindeki `initial-password` dosyasını okuyun. |
| `JWT_SECRET` | Panel oturumlarını imzalar; loopback dışı bağlantı için gereklidir. |
| `API_KEY_SECRET` | Ağ geçidi anahtar doğrulamasını korur; örnek değeri değiştirin. |
| `MACHINE_ID_SALT` | Makine kimlikleri için salt; örnek değeri değiştirin. |
| `DATA_DIR` | Kalıcı veri dizini; Unix kullanıcısının ev dizinindeki `.proxyroute` varsayılandır. |
| `TRUSTED_PROXIES` | Güvenilir proxy adımları için isteğe bağlı, virgülle ayrılmış IP veya CIDR listesi. |

SQLite ana veritabanını `DATA_DIR/db/data.sqlite` altında tutar; geçişler başlangıçta çalışır. Güncellemeden önce verileri ve eşleşen gizli değerleri yedekleyin. Sağlayıcı anahtarları ayrı bir dizindedir ve kendi arşivini gerektirir; bunlar olmadan sağlayıcı hesapları kurtarılamaz. Bkz. [yedekleme ve geri yükleme](docs/OPERATIONS.md#backup-and-restore).

### Ters proxy kontrol listesi

Yukarıdaki ekip sunucusu komutu ilk dört maddeyi ayarlar. Kendi proxy'niz için [Nginx, Caddy ve Zoraxy talimatlarını](docs/TEAM_SERVER.md#use-your-own-reverse-proxy) izleyin ve şunları kontrol edin:

1. Uygulamaya doğrudan erişimi sınırlandırın ve TLS bağlantısını güvenilir bir proxy üzerinde sonlandırın.
2. Loopback dışı proxy adımları için `TRUSTED_PROXIES` ayarlayın; rastgele istemcilere güvenmeyin.
3. Proxy'nin gözlemlediği istemci adresini `X-Forwarded-For` sonuna eklemesini veya başlığı değiştirmesini sağlayın; yalnız `X-Real-IP` kullanılıyorsa onun üzerine yazın. Özgün `Host` değerini koruyun ve `X-Forwarded-Proto` başlığını `https` yapın.
4. Akış yanıtlarını arabelleğe almadan iletin, uzun sessizliklere izin verin ve 128 MiB'a kadar istek gövdelerini kabul edin.
5. Farklı istemciler için giriş ve hız sınırlama davranışını doğrulayın. Bu sürüm `TRUST_PROXY` okumaz.
6. Proxy üzerinden panel yönetimine güvenmeden önce `tunnelDashboardAccess` ayarını inceleyin.
7. Security Center'ı genel adresten açın; ters proxy, güvenilir proxy ve doğrudan erişim kontrollerindeki uyarıları giderin.

İmzalı güncellemeler, host güncelleyicisinin kurulumu ve panelden güncelleme için [kurulum](docs/INSTALL.md) ve [operasyonlar](docs/OPERATIONS.md) belgelerine bakın. Konteynerler ise imaj yeniden derlenip dağıtılarak güncellenir.

## Belgeler

- [VPS üzerinde ekip sunucusu](docs/TEAM_SERVER.md)
- [Kurulum](docs/INSTALL.md) ve [yapılandırma](docs/CONFIGURATION.md)
- [Operasyon ve kurtarma](docs/OPERATIONS.md) ve [yönetim kılavuzu](docs/ADMINISTRATION.md)
- [Mimari](docs/ARCHITECTURE.md) ve [proje durumu](docs/PROJECT_STATUS.md)
- [Mevcut istek akışı](docs/architecture/current-state.md), [RBAC](docs/architecture/rbac.md) ve [bütçeli çıkarım](docs/architecture/budget-inference.md)
- [CLI](cli/README.md) ve [testler](tests/README.md)
- [Değişiklik günlüğü](CHANGELOG.md), [motor kuralları](open-sse/AGENTS.md) ve [geliştirici rehberi](CLAUDE.md)
- [English](README.md)

## Güvenlik bildirimleri

Güvenlik açıklarını herkese açık issue yerine deponun özel güvenlik bildirimi yoluyla iletin. Sağlayıcı kimlik bilgilerini, ağ geçidi anahtarlarını veya hassas günlükleri yayımlamayın.

## Lisans ve kaynak

MIT; [LICENSE](LICENSE) dosyasına bakın. [ProxyRoute](https://github.com/ckrkmz/proxyroute) ve katkıda bulunanların çalışmaları temel alınmıştır. Sürümler `<major>.<minor>.<patch>` biçimindedir.
