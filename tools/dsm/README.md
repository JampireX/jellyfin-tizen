# Автообновление Jellyfin на Samsung TV с Synology DSM

```
git push в master ──► GitHub Actions ──► Release "jellyfin-tizen-<версия web>" (сборка приложения)
                                     └─► ghcr.io/jampirex/jellyfin-tizen-updater (образ апдейтера)

Container Manager: проект jellyfin-tizen-updater (контейнер работает постоянно)
  каждые CHECK_INTERVAL секунд:
  1. версия сервера Jellyfin → нужная сборка, проверка по build-info.env (~300 байт)
  2. есть ТВ без этой сборки, и он готов? иначе ждать
  3. скачать сборку → через Docker NAS скачать образ Tizen SDK (один раз) → подписать и установить
     в SDK-контейнере jellyfin-tizen-sdk (он работает постоянно) → уведомление в DSM
```

Сертификат и пароль остаются на NAS: в GitHub публикуется неподписанная сборка.

## 1. Подготовка (один раз)

Требования: DSM 7.2+, **x86_64**, пакет **Container Manager**, ~3 ГБ места (образ Tizen SDK ~2 ГБ хранится постоянно).

1. **Центр пакетов** → установить **Container Manager**.
2. **File Station** → в общей папке `docker` создать `jellyfin-tizen/certs` и положить туда `author.p12`, `distributor.p12`, `distributor.crt`, `device-profile.xml`, `passwords.env` (их выдаёт [`tools/certificate`](../certificate/README.md) или приложение для Windows, см. [«Добавить телевизор»](#добавить-телевизор)). В **Панель управления → Общая папка → docker → Разрешения** оставить доступ только администраторам.
3. Закрепить в роутере IP за NAS и телевизором.
4. На ТВ: **Apps** → `12345` (на One UI: **Apps → App Settings** → `12345`) → **Developer mode: On**, **Host PC IP** = IP NAS → перезагрузить ТВ (держать кнопку питания до логотипа).

## 2. Проект в Container Manager

**Container Manager → Проект → Создать**:
- **Название проекта:** `jellyfin-tizen-updater`
- **Путь:** `/docker/jellyfin-tizen` (та же папка)
- **Источник:** «Создать docker-compose.yml» → вставить и поправить `TV_IP`, `JELLYFIN_SERVER`, `TZ`:

```yaml
services:
  jellyfin-tizen-updater:
    image: ghcr.io/jampirex/jellyfin-tizen-updater:latest
    container_name: jellyfin-tizen-updater
    restart: unless-stopped
    stop_grace_period: 2m
    network_mode: host
    environment:
      TV_IP: "192.168.2.150"
      JELLYFIN_SERVER: "http://127.0.0.1:8096"
      CHECK_INTERVAL: "60"
      TZ: "Europe/Moscow"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /volume1/docker/jellyfin-tizen:/volume1/docker/jellyfin-tizen
```

→ **Далее** → (Web Station не нужен) → **Готово**. Container Manager скачает образ и запустит контейнер `jellyfin-tizen-updater`.

Почему так:
- `network_mode: host` — ТВ принимает подключения только с IP хоста (NAS);
- `/var/run/docker.sock` — апдейтер сам скачивает образ Tizen SDK и запускает SDK-контейнер для подписи и установки;
- папка данных монтируется **по тому же пути**: SDK-контейнер запускает Docker самого NAS, и ему нужны пути NAS. Контейнер проверяет это при старте и подсказывает, если путь другой. Папка сертификата (`CERTS_DIR`, по умолчанию `certs/`) должна лежать внутри неё;
- `stop_grace_period: 2m` — при остановке контейнера посреди установки апдейтер прерывает её и удаляет SDK-контейнер, временные файлы и блокировку; по умолчанию Docker ждёт только 10 секунд.

Старую задачу в **Планировщике задач** удалите, если она была.

Про права: доступ к `/var/run/docker.sock` равнозначен правам root на NAS — через него запускаются SDK-контейнер и служебный контейнер уведомлений. Поэтому отдельная сеть (bridge) безопасности не добавит, а `network_mode: host` нужен и по делу: апдейтер сверяет **Host PC IP** на ТВ с адресами NAS, а `JELLYFIN_SERVER: http://127.0.0.1:8096` указывает на сам NAS. Сам контейнер портов не открывает: он только обращается к GitHub, Jellyfin и ТВ.

### Настройки (environment)

| Переменная | |
|---|---|
| `TV_IP` | адрес ТВ; несколько — через пробел или запятую (обязательно) |
| `JELLYFIN_SERVER` | адрес Jellyfin, видимый с NAS: ставится сборка под его версию. Без него — последний релиз Jellyfin Web |
| `CHECK_INTERVAL` | период проверки, секунд (по умолчанию 60) |
| `TZ` | часовой пояс для логов |
| `INSTALL_WHEN_VISIBLE` | `1` — ставить, даже если Jellyfin на экране (прервёт просмотр) |
| `INSTALL_RETRY` | минут до повтора после ошибки (по умолчанию 30) |
| `NOTIFY` | `0` — без уведомлений DSM |
| `REMOVE_IMAGE` | `1` — удалять образ Tizen SDK после использования |
| `CERT_PASSWORD` | пароль сертификата, если нет `certs/passwords.env` |
| `WORK_DIR` | папка данных (по умолчанию `/volume1/docker/jellyfin-tizen`; монтировать по тому же пути) |
| `REPO` | репозиторий со сборками (по умолчанию `JampireX/jellyfin-tizen`) |
| `UPDATE_CHANNEL` | `build` (по умолчанию) — каждая сборка приложения; `release` — только стабильные релизы `v12.4.N` (см. ниже) |
| `WAKE_HOURS` | например `3-5`: в эти часы будить выключенный ТВ для обновления и выключать после (см. [Ночная установка](#ночная-установка-wake-on-lan)) |
| `TV_MAC` | MAC-адреса ТВ для Wake-on-LAN, `IP=MAC` через запятую (по умолчанию апдейтер запоминает их сам) |

После изменения: **Проект → jellyfin-tizen-updater → Действие → Остановить**, поправить YAML, **Сборка** (Build), **Запустить**.

## 3. Проверка

- **Контейнер → jellyfin-tizen-updater → Журнал**: при старте строка `Jellyfin Tizen updater: TV …`, дальше — только изменения (`TV …: up to date`, `installing`, `installed`…). Те же записи в `jellyfin-tizen/logs/updater.log`, подробности установки — в `logs/install-<IP>-*.log`.
- Уведомления: **Контейнер → jellyfin-tizen-updater → Терминал → Создать → bash** (или по SSH `docker exec -it jellyfin-tizen-updater bash`) и:
  ```sh
  updater --test-notify
  ```
  Должно прийти уведомление в DSM (колокольчик) и запись в **Центр журналов**.

## Команды внутри контейнера

Терминал контейнера (Container Manager) или `docker exec -it jellyfin-tizen-updater <команда>` по SSH:

| Команда | |
|---|---|
| `updater` | проверить и установить сейчас (с выводом на экран) |
| `updater --reinstall` | удалить с ТВ и поставить заново (после смены сертификата или если стоит версия из магазина) |
| `updater --duid` | DUID телевизоров из `TV_IP` — для выпуска сертификата |
| `updater --pair-tv` | разрешить апдейтеру выключать ТВ (для ночной установки): подтвердите запрос на экране ТВ |
| `updater --wake-test` | проверить ночную установку: выключить ТВ, разбудить по сети, выключить снова |
| `updater --test-notify` | тестовое уведомление DSM |
| `updater --help` | все параметры |

Если в этот момент идёт плановая проверка, команда скажет `Another run is in progress` — повторите через минуту (если идёт установка — через несколько минут).

Если `updater --reinstall` не удался, приложения на ТВ нет (оно удаляется перед установкой): апдейтер сам поставит его снова через `INSTALL_RETRY` минут, либо повторите команду. Об ошибке `--reinstall` уведомляет каждый раз, а не только при первой ошибке сборки.

## Поведение

- **Каждую минуту** — только запрос версии сервера и `build-info.env`. ТВ опрашивается, только если на нём не та сборка; сборка скачивается, только когда ТВ готов к установке.
- **Установка** — на включённый ТВ в режиме разработчика с IP хоста этого NAS. Пока Jellyfin на экране или ТВ в режиме ожидания (новые ТВ отвечают по сети и в standby), установка ждёт. Готовность проверяется ещё раз прямо перед установкой: скачивание образа или установка на другой ТВ могут занять минуты. После установки приложение не запускается.
- **Образ Tizen SDK** (`vitalets/tizen-webos-sdk:3.0`, ~2 ГБ) скачивается один раз и остаётся; SDK-контейнеры удаляются сразу после работы.
- **Уведомления DSM** — при успешном обновлении и при первой ошибке установки новой сборки (повторы не уведомляют): в центр уведомлений DSM и в **Центр журналов**. Утилиты уведомлений есть только на самом NAS, поэтому апдейтер запускает их там через Docker коротким привилегированным контейнером (`nsenter`).
- **Повторы** после ошибки — через 30 минут (`INSTALL_RETRY`).
- **Jellyfin не отвечает** (ночью сервер бывает занят плановыми задачами или перезапускается): апдейтер спрашивает дважды по 10 секунд, а затем берёт последнюю известную версию сервера и ставит сборку под неё. Если сервер ещё ни разу не ответил, проверка пропускается (`… is unreachable: update check skipped`).
- **Ограничения по времени**: скачивание образа Tizen SDK — 60 минут, установка на ТВ — 15 минут, чтение DUID — 2 минуты. Зависший шаг прерывается, SDK-контейнер удаляется, это считается ошибкой установки, следующие проверки идут как обычно.
- **Новая сборка той же версии** заменяет файлы релиза на месте (`jellyfin-tizen.tar.gz`, затем `build-info.env`). Если апдейтер попал на этот момент, он пишет `Build … is being replaced` и ставит сборку при следующей проверке; это не ошибка и без уведомления. Архив проверяется по `PACKAGE_SHA256` из `build-info.env`.
- **Остановка контейнера** во время установки прерывает её; при следующем запуске установка начнётся заново.

## Только стабильные релизы

По умолчанию ставится каждая сборка: GitHub собирает приложение после каждого изменения. С `UPDATE_CHANNEL: "release"` апдейтер ставит только стабильные релизы `v12.4.N` из [Releases](https://github.com/JampireX/jellyfin-tizen/releases) — их выпускает workflow **Release** (Actions → Release → Run workflow) из уже проверенной сборки. Релиз должен быть для версии вашего сервера Jellyfin (например, 12.4): после обновления сервера до новой версии апдейтер ждёт релиза для неё и пишет об этом в журнал.

## Ночная установка (Wake-on-LAN)

Обычно обновление ждёт, пока ТВ включат. С `WAKE_HOURS` апдейтер сам будит выключенный ТВ в заданные часы, ставит обновление и выключает ТВ снова. Раз за ночь на каждую сборку: если ТВ не проснулся, следующая попытка — следующей ночью или когда ТВ включат.

1. На ТВ: **Настройки → Общие → Сеть → Экспертные настройки → Включение с мобильного устройства** (Power On with Mobile) — **Вкл**. По Wi-Fi пробуждение работает не на всех моделях; по кабелю — надёжно.
2. В YAML проекта: `WAKE_HOURS: "3-5"` (с 03:00 до 04:59 по `TZ`) → Остановить → Сборка → Запустить.
3. Один раз, при включённом ТВ, в терминале контейнера:
   ```sh
   updater --pair-tv
   ```
   На ТВ появится запрос на подключение «Jellyfin Tizen updater» — разрешите. Без этого апдейтер не сможет выключить ТВ и будить его не станет. Заодно запоминается MAC-адрес ТВ (если нет — задайте `TV_MAC: "192.168.2.150=AA:BB:CC:DD:EE:FF"`, MAC: **Настройки → Поддержка → Об этом телевизоре**).
4. Проверка: `updater --wake-test` — ТВ выключится, через несколько секунд проснётся по сети и снова выключится.

Если ТВ после пробуждения сам открыл Jellyfin (функция «Автозапуск последнего приложения»), обновление всё равно ставится: ночью его никто не смотрит. Если выключить ТВ не удалось, придёт уведомление DSM. Ночная установка работает только в контейнере (Container Manager): в образе есть `socat` и `websocat`.

## Обновление апдейтера

GitHub публикует новый образ `ghcr.io/jampirex/jellyfin-tizen-updater:latest` при каждом изменении `tools/dsm`. Чтобы его получить: **Проект → jellyfin-tizen-updater → Действие → Остановить → Сборка (Build) → Запустить** (или **Образ** → `ghcr.io/jampirex/jellyfin-tizen-updater` → **Обновить**, если DSM показывает доступное обновление). По SSH:

```sh
sudo docker pull ghcr.io/jampirex/jellyfin-tizen-updater:latest
cd /volume1/docker/jellyfin-tizen && sudo docker compose up -d
```

## Добавить телевизор

1. На новом ТВ: режим разработчика, Host PC IP = IP NAS, перезагрузка.
2. Добавьте его в `TV_IP` (через запятую) и выполните в контейнере `updater --duid`.
3. Выпустите сертификат дистрибьютора с DUID нового ТВ. Нужна **та же папка сертификата**, что и при первом выпуске (по умолчанию `jellyfin-tizen-certs`), целиком: по `author.p12` в ней сохраняется прежний сертификат автора, а по `distributor.crt` — уже записанные ТВ. Если папки нет, скопируйте в новую папку все файлы из `certs/` на NAS.
   - **Windows, проще всего** — приложение [`tools/certificate-app`](../certificate-app): готовый `.exe` в [GitHub Releases](https://github.com/JampireX/jellyfin-tizen/releases/tag/certificate-app-v1.0.0) (тег `certificate-app-v1.0.0`), Python не нужен. Папкой сертификата можно сразу указать папку NAS `\\NAS\docker\jellyfin-tizen\certs`: приложение прочитает из неё ТВ и запишет туда новые файлы.
   - **Скрипт** ([tools/certificate](../certificate/README.md)): `python3 samsung-certificate.py --duid DUID` (в Windows — `py samsung-certificate.py --duid DUID`), затем скопируйте в `certs/` на NAS `distributor.p12`, `distributor.crt` и `device-profile.xml`.
4. Приложение на старых ТВ переустанавливать не нужно; на новый ТВ апдейтер поставит его при следующей проверке.

## Файлы на NAS

```
/volume1/docker/jellyfin-tizen/
├── docker-compose.yml     проект Container Manager
├── certs/                 author.p12, distributor.p12, distributor.crt, device-profile.xml, passwords.env
├── state/                 tv-<IP>.installed, *.status, *.failed
├── logs/                  updater.log, install-<IP>-*.log (последние 10)
└── .scripts/              скрипты для SDK-контейнера (создаются автоматически)
```

## Что делать, если…

| В журнале | Что делать |
|---|---|
| `No access to Docker: mount /var/run/docker.sock` | В YAML нет тома `/var/run/docker.sock:/var/run/docker.sock` |
| `Mount … at the same path inside the container` | Том данных должен быть `/volume1/docker/jellyfin-tizen:/volume1/docker/jellyfin-tizen` |
| `No build 'jellyfin-tizen-v12.4.1' in … releases` | Нет сборки под версию сервера: **Actions → Build → Run workflow** с `web-ref` = эта версия (или дождаться ежечасной проверки) |
| `No build …` для новой версии Jellyfin, хотя ежечасная проверка должна была её собрать | GitHub отключает расписание в публичных репозиториях после 60 дней без активности: **Actions → Build → Enable workflow**, затем **Run workflow** |
| `Build … is being replaced` | Норма: GitHub как раз публикует новую сборку, установка — при следующей проверке. Если держится дольше ~10 минут — **Actions → Build → Run workflow** |
| `TV …: off or unreachable` | Норма, пока ТВ выключен: установка пройдёт после включения |
| `TV …: in standby` | ТВ в режиме ожидания (сетевой standby): установка пройдёт после включения |
| `Host PC IP is …, not this NAS` | На ТВ: Apps → `12345` → IP NAS, затем перезагрузить ТВ |
| `Developer Mode is off` | Включить режим разработчика (сбрасывается после сброса ТВ и иногда после обновления прошивки) |
| `Author certificate not match` в `install-*.log` | На ТВ Jellyfin с другим сертификатом (из магазина или прежней сборки): `updater --reinstall` или удалить Jellyfin на ТВ |
| `Invalid certificate chain` в `install-*.log` | Сертификат не содержит DUID этого ТВ: перевыпустить с его DUID |
| `Can't download Docker image` | Нет интернета или места на диске (`timed out after 60 min` — очень медленная сеть) |
| `installation timed out` | ТВ перестал отвечать посреди установки (выключили, пропала сеть): повтор через `INSTALL_RETRY` минут. Подробности — в `install-*.log` |
| Контейнер `jellyfin-tizen-sdk` в Container Manager | Это SDK-контейнер апдейтера: он запускается один раз и работает постоянно (простаивает между обновлениями). Раньше на каждую установку запускался временный контейнер, и DSM после каждого обновления сообщал «контейнер неожиданно завершил работу». Не останавливайте его вручную; если удалить — апдейтер создаст заново |

## Без Container Manager

Скрипт можно запускать и напрямую по SSH (от root), например из Планировщика задач: `bash jellyfin-tizen-updater.sh --tv IP --server http://127.0.0.1:8096 --certs /volume1/docker/jellyfin-tizen/certs`. Скачать скрипты: `curl -fsSL https://github.com/JampireX/jellyfin-tizen/archive/refs/heads/master.tar.gz | tar -xz --strip-components=3 jellyfin-tizen-master/tools/dsm`. Справка: `bash jellyfin-tizen-updater.sh --help`.
