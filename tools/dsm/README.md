# Автообновление Jellyfin на Samsung TV с Synology DSM

Схема:

```
git push в master ──► GitHub Actions (Build) ──► Release "jellyfin-tizen-<версия web>"
                                             │  jellyfin-tizen.tar.gz + build-info.env
                                             ▼
DSM, каждую минуту: jellyfin-tizen-updater.sh
  1. версия сервера Jellyfin → нужная сборка (например jellyfin-tizen-v12.4)
  2. build-info.env изменился? → скачать пакет (иначе ничего не делать, ~1 с)
  3. ТВ включён, в режиме разработчика и Jellyfin не на экране? → подписать и установить
```

NAS ничего не собирает. Сертификат и пароль остаются на NAS: в GitHub публикуется неподписанная сборка.

## 1. GitHub

1. Запушьте изменения в `master` (ветку по умолчанию).
2. В форке включите Actions: вкладка **Actions** → «I understand my workflows, go ahead and enable them».
3. Дождитесь workflow **Build**: в **Releases** появится `jellyfin-tizen-v12.4` (pre-release).
   - Каждый пуш в `master` пересобирает Release. Пуши в другие ветки и PR только собираются и тестируются.
   - Раз в час workflow проверяет новые релизы Jellyfin Web и собирает их; если сборка уже опубликована, он завершается за секунды.
   - Сборка под другую версию web: **Actions → Build → Run workflow**, `web-ref` = `v12.3`.

## 2. Synology (один раз)

Требования: DSM 7.2+, **x86_64** (образ Tizen SDK только amd64), пакет **Container Manager**.

1. Создайте папку `/volume1/docker/jellyfin-tizen` и положите в неё оба скрипта из `tools/dsm/`:
   `jellyfin-tizen-updater.sh` и `jellyfin-tizen-dsm.sh`.
2. Положите сертификат в `/volume1/docker/jellyfin-tizen/certs`:
   - `author.p12`, `distributor.p12` — из `~/SamsungCertificate/<профиль>/` на ПК, где создавался сертификат Samsung (в него должен входить DUID телевизора);
   - `device-profile.xml` — оттуда же, если есть (скрипт сам отправит его на ТВ);
   - `passwords.env`:
     ```
     AUTHOR_PASSWORD=пароль_автора
     DISTRIBUTOR_PASSWORD=пароль_дистрибьютора
     ```
     Если пароль один и тот же, достаточно `CERT_PASSWORD=...`. Пробелы вокруг `=` не ставьте.
   - Закройте доступ: `chmod 700 certs && chmod 600 certs/*`.

   Без сертификата (`--certs` не указан) используется тестовый сертификат Tizen, но ТВ с Tizen 8+ его, скорее всего, не примут.
3. Закрепите IP за NAS и телевизором в роутере (DHCP reservation).

## 3. Телевизор

**Apps** → набрать `12345` (на One UI: **Apps → App Settings** → `12345`) → **Developer mode: On**, **Host PC IP** = IP NAS → **OK** → полностью перезагрузите ТВ: держите кнопку питания до логотипа Samsung.

## 4. Первый запуск вручную (SSH)

```sh
sudo -i
docker pull vitalets/tizen-webos-sdk:3.0      # ~2 ГБ, один раз
bash /volume1/docker/jellyfin-tizen/jellyfin-tizen-updater.sh \
    --tv 192.168.1.50 \
    --server http://127.0.0.1:8096 \
    --certs /volume1/docker/jellyfin-tizen/certs
cat /volume1/docker/jellyfin-tizen/logs/updater.log
```

- `--server` — адрес Jellyfin, видимый с NAS. По нему выбирается сборка той же версии web, что и сервер. Без `--server` берётся последний релиз Jellyfin Web.
- Несколько телевизоров: `--tv 192.168.1.50 --tv 192.168.1.51`.
- Другой репозиторий со сборками: `--repo OWNER/NAME`.

## 5. Планировщик задач DSM

**Панель управления → Планировщик задач → Создать → Запланированная задача → Пользовательский скрипт**

| Вкладка | Поле | Значение |
|---|---|---|
| Общие | Задача | `Jellyfin Tizen updater` |
| | Пользователь | **root** |
| | Включено | ✓ |
| Расписание | Выполнять в следующие дни | Ежедневно |
| | Время первого запуска | `00:00` |
| | Частота | **Каждую минуту** |
| | Время последнего запуска | `23:59` |
| Настройки задачи | Уведомление по эл. почте | ✓ «только при ненормальном завершении скрипта» (по желанию) |
| | Пользовательский скрипт | см. ниже |

```sh
bash /volume1/docker/jellyfin-tizen/jellyfin-tizen-updater.sh --tv 192.168.1.50 --server http://127.0.0.1:8096 --certs /volume1/docker/jellyfin-tizen/certs
```

«Сохранять результаты вывода» не включайте: скрипт ведёт собственный лог и пишет в него только изменения состояния.

## Как это работает

- **Сборка в GitHub** запускается после каждого пуша. Ежечасная проверка ничего не делает, если для последнего релиза Jellyfin Web уже опубликована сборка того же коммита.
- **DSM скачивает пакет только при новой сборке**: каждую минуту загружается лишь `build-info.env` (~300 байт). Пакет качается, когда в нём меняется коммит web или форка.
- **Установка** идёт только на включённый ТВ в режиме разработчика с IP хоста этого NAS. Пока Jellyfin на экране, установка ждёт, чтобы не прервать просмотр; `--install-when-visible` отключает это ожидание. После установки приложение не запускается.
- **Повторы**: после неудачной установки следующая попытка через 30 минут (`--install-retry`), после неудачной загрузки — через 10 минут. Ошибка завершает скрипт с кодом 1, и DSM может прислать письмо.
- **Параллельные запуски** исключены блокировкой: пока идёт установка, следующие запуски сразу выходят.
- **Версия приложения** равна версии Jellyfin Web (например, `12.4.0`). Её видно на сервере в **Панель → Устройства**.

## Файлы

```
/volume1/docker/jellyfin-tizen/
├── jellyfin-tizen-updater.sh, jellyfin-tizen-dsm.sh
├── certs/                 author.p12, distributor.p12, device-profile.xml, passwords.env
├── package/               последняя скачанная сборка
├── build-info.env         её версии
├── state/                 tv-<IP>.installed — что стоит на ТВ; *.status — последнее состояние
└── logs/                  updater.log, install-<IP>-*.log (последние 10)
```

## Что делать, если…

| В `logs/updater.log` | Что делать |
|---|---|
| `No build 'jellyfin-tizen-v12.4' in … releases` | Нет сборки под версию сервера: запустите **Actions → Build** с `web-ref` = эта версия |
| `TV …: off or unreachable` | Норма, пока ТВ выключен: установка пройдёт после включения |
| `Host PC IP is …, not this NAS` | На ТВ: Apps → `12345` → IP NAS, затем перезагрузить ТВ |
| `Developer Mode is off` | Включить режим разработчика (сбрасывается после сброса ТВ и иногда после обновления прошивки) |
| `installation failed` + `certificate` в `install-*.log` | Нужен сертификат Samsung с DUID этого ТВ. Если сертификат меняли, переустановите один раз: `bash jellyfin-tizen-dsm.sh 192.168.1.50 --install-only --reinstall --certs …` |
| Приложение удалили с ТВ | Удалите `state/tv-<IP>.installed`, через минуту оно встанет снова |

## Без GitHub: сборка на NAS

`jellyfin-tizen-dsm.sh` умеет собрать всё на самом NAS (Node 24 в Docker, 15–40 минут, желательно 4 ГБ RAM и больше):

```sh
bash jellyfin-tizen-dsm.sh 192.168.1.50 --web-ref v12.4 --certs /volume1/docker/jellyfin-tizen/certs
```

Справка по параметрам: `bash jellyfin-tizen-dsm.sh --help`.
