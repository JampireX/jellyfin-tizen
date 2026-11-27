# Автообновление Jellyfin на Samsung TV с Synology DSM

```
git push в master ──► GitHub Actions (Build) ──► Release "jellyfin-tizen-<версия web>"
                                                      │  jellyfin-tizen.tar.gz + build-info.env
                                                      ▼
DSM, каждую минуту: jellyfin-tizen-updater.sh
  1. версия сервера Jellyfin → нужная сборка (например jellyfin-tizen-v12.4), проверка по build-info.env
  2. есть ТВ без этой сборки, и он готов? иначе выход (~1 с)
  3. скачать сборку → подписать и установить в контейнере Tizen SDK → удалить сборку и контейнер
```

NAS ничего не собирает. Сертификат и пароль остаются на NAS: в GitHub публикуется неподписанная сборка.
После обновления на диске остаются только `logs/` и `state/` (несколько файлов по нескольку байт).

## Структура

```
tools/dsm/
├── jellyfin-tizen-updater.sh   точка входа (планировщик задач)
├── lib/
│   ├── common.sh               лог, ошибки, проверки, разбор JSON/env
│   ├── state.sh                блокировка, статусы, повторы, что установлено на ТВ
│   ├── release.sh              выбор и скачивание сборки из GitHub Releases
│   ├── tv.sh                   готовность ТВ (вкл., режим разработчика, IP хоста, Jellyfin не на экране)
│   ├── certs.sh                сертификат и пароли
│   └── docker.sh               образ (скачивается один раз), запуск и удаление контейнеров
└── container/                  выполняется внутри контейнера Tizen SDK
    ├── connect.sh              подключение к ТВ по sdb
    ├── install.sh              подпись и установка
    └── duid.sh                 DUID телевизора (для сертификата)
```

## 1. GitHub

1. Включите Actions в форке: вкладка **Actions** → включить workflows.
2. Каждый пуш в `master` собирает приложение и обновляет Release `jellyfin-tizen-<версия web>`. Пуши в другие ветки и PR только собираются и тестируются.
3. Раз в час workflow проверяет новые релизы Jellyfin Web. Если сборка уже опубликована, он завершается за секунды.
4. Сборка под другую версию web: **Actions → Build → Run workflow**, `web-ref` = например `v12.3`.

## 2. Synology (один раз)

Требования: DSM 7.2+, **x86_64** (образ Tizen SDK только amd64), пакет **Container Manager**, около 3 ГБ свободного места (образ Tizen SDK ~2 ГБ хранится постоянно).

1. **Центр пакетов** → установить **Container Manager**.
2. **Панель управления → Терминал и SNMP** → включить **SSH** (после настройки можно выключить).
3. Закрепить в роутере IP за NAS и телевизором.
4. Скачать скрипты (по SSH):
   ```sh
   sudo -i
   mkdir -p /volume1/docker/jellyfin-tizen/certs
   cd /volume1/docker/jellyfin-tizen
   curl -fsSL https://github.com/JampireX/jellyfin-tizen/archive/refs/heads/master.tar.gz \
       | tar -xz --strip-components=3 jellyfin-tizen-master/tools/dsm
   chmod -R go-rwx /volume1/docker/jellyfin-tizen
   ```
   Так же обновляются скрипты. Образ Docker скачивать вручную не нужно.
5. Сертификат — в `/volume1/docker/jellyfin-tizen/certs`. Нет сертификата — выпусти его скриптом [`tools/certificate`](../certificate/README.md) на ПК (Tizen Studio не нужен); DUID телевизора для него выдаст NAS:
   ```sh
   bash /volume1/docker/jellyfin-tizen/jellyfin-tizen-updater.sh --tv 192.168.1.50 --duid
   ```
   - `author.p12`, `distributor.p12` — из `~/SamsungCertificate/<профиль>/` на ПК, где создавался сертификат Samsung (в Windows `C:\Users\<имя>\SamsungCertificate\<профиль>\`). В сертификат должен входить DUID телевизора;
   - `device-profile.xml` — оттуда же, если есть (будет отправлен на ТВ);
   - `passwords.env`:
     ```
     AUTHOR_PASSWORD=пароль_автора
     DISTRIBUTOR_PASSWORD=пароль_дистрибьютора
     ```
     Если пароль один, достаточно `CERT_PASSWORD=...`. Пробелы вокруг `=` не ставьте.
   - В **Панель управления → Общая папка → docker → Разрешения** оставьте доступ только администраторам.

   Без сертификата (`--certs` не указан) используется тестовый сертификат Tizen, но ТВ с Tizen 8+ его обычно не принимают.

## 3. Телевизор

**Apps** → набрать `12345` (на One UI: **Apps → App Settings** → `12345`) → **Developer mode: On**, **Host PC IP** = IP NAS → **OK** → полностью перезагрузить ТВ: держать кнопку питания до логотипа Samsung.

## 4. Первый запуск вручную

```sh
bash /volume1/docker/jellyfin-tizen/jellyfin-tizen-updater.sh \
    --tv 192.168.1.50 --server http://127.0.0.1:8096 \
    --certs /volume1/docker/jellyfin-tizen/certs; echo "rc=$?"
cat /volume1/docker/jellyfin-tizen/logs/updater.log
```

- `--server` — адрес Jellyfin, видимый с NAS. По нему выбирается сборка той же версии web. Без `--server` берётся последний релиз Jellyfin Web.
- Несколько телевизоров: `--tv 192.168.1.50 --tv 192.168.1.51`. Образ один на все ТВ.
- Первая установка дольше обычной: один раз скачивается образ Tizen SDK (~2 ГБ), дальше он используется повторно.

## 5. Планировщик задач DSM

**Панель управления → Планировщик задач → Создать → Запланированная задача → Пользовательский скрипт**

| Вкладка | Поле | Значение |
|---|---|---|
| Общие | Задача | `Jellyfin Tizen updater` |
| | Пользователь | **root** |
| Расписание | Выполнять в следующие дни | Ежедневно |
| | Время первого запуска | `00:00` |
| | Частота | **Каждую минуту** |
| | Время последнего запуска | `23:59` |
| Настройки задачи | Уведомление по эл. почте | «только при ненормальном завершении скрипта» (по желанию) |
| | Пользовательский скрипт | см. ниже |

```sh
bash /volume1/docker/jellyfin-tizen/jellyfin-tizen-updater.sh --tv 192.168.1.50 --server http://127.0.0.1:8096 --certs /volume1/docker/jellyfin-tizen/certs
```

«Сохранять результаты вывода» не включайте: скрипт пишет собственный лог, только при изменениях.

## Поведение

- **Ничего лишнего каждую минуту**: запрос версии сервера и `build-info.env` (~300 байт). ТВ опрашивается только если на нём не та сборка; сборка скачивается только когда ТВ готов к установке.
- **Установка** идёт только на включённый ТВ в режиме разработчика с IP хоста этого NAS. Пока Jellyfin на экране, установка ждёт, чтобы не прервать просмотр (`--install-when-visible` — ставить сразу). После установки приложение не запускается.
- **Образ Tizen SDK** (~2 ГБ) скачивается при первой необходимости и остаётся на NAS, чтобы не качать его при каждом обновлении. Удалять его после каждого использования: `--remove-image`; удалить вручную: `docker rmi vitalets/tizen-webos-sdk:3.0`.
- **Без лишних файлов**: сборка и подписанный пакет лежат во временной папке, контейнер запускается с `--rm`. Всё это убирается и при ошибке, и при прерывании. Если установка не удалась, в `install-*.log` попадает конец журнала Tizen CLI (без паролей).
- **Повторы**: после неудачи следующая попытка для этого ТВ через 30 минут (`--install-retry`). Ошибка завершает скрипт с кодом 1, и DSM может прислать письмо.
- **Один экземпляр**: пока идёт установка, следующие запуски сразу выходят.
- **Версия приложения** = версия Jellyfin Web (например `12.4.0`). Её видно на сервере в **Панель → Устройства**.

## Файлы на NAS

```
/volume1/docker/jellyfin-tizen/
├── jellyfin-tizen-updater.sh, lib/, container/   скрипты
├── certs/                 author.p12, distributor.p12, device-profile.xml, passwords.env
├── state/                 tv-<IP>.installed, *.status, *.failed
└── logs/                  updater.log, install-<IP>-*.log (последние 10)
```

## Что делать, если…

| В `logs/updater.log` | Что делать |
|---|---|
| `No build 'jellyfin-tizen-v12.4.1' in … releases` | Нет сборки под версию сервера: **Actions → Build → Run workflow** с `web-ref` = эта версия (или дождаться ежечасной проверки) |
| `TV …: off or unreachable` | Норма, пока ТВ выключен: установка пройдёт после включения |
| `Host PC IP is …, not this NAS` | На ТВ: Apps → `12345` → IP NAS, затем перезагрузить ТВ |
| `Developer Mode is off` | Включить режим разработчика (сбрасывается после сброса ТВ и иногда после обновления прошивки) |
| `installation failed` + `certificate` в `install-*.log` | Нужен сертификат Samsung с DUID этого ТВ. Если сертификат меняли, запустите один раз вручную с `--reinstall` |
| `Author certificate not match` в `install-*.log` | На ТВ уже стоит Jellyfin с другим сертификатом (из магазина Samsung или прежней сборки): запустите один раз с `--reinstall` или удалите Jellyfin на ТВ (Приложения → Jellyfin → Удалить) |
| `Can't download Docker image` | Нет интернета или места на диске |
| Приложение удалили с ТВ | Удалите `state/tv-<IP>.installed` или запустите с `--reinstall` |

Справка по параметрам: `bash jellyfin-tizen-updater.sh --help`.

## Добавить телевизор

1. На новом ТВ: режим разработчика, Host PC IP = IP NAS, перезагрузка.
2. `bash jellyfin-tizen-updater.sh --tv IP_НОВОГО_ТВ --duid` → DUID.
3. На ПК: `python samsung-certificate.py --duid DUID` (см. [tools/certificate](../certificate/README.md)) → заменить на NAS `distributor.p12` и `device-profile.xml`.
4. Добавить `--tv IP_НОВОГО_ТВ` в задачу планировщика.
