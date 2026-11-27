# Сертификат Samsung без Tizen Studio

`samsung-certificate.py` выпускает сертификат Samsung (author + distributor) для установки Jellyfin на телевизоры Samsung. Tizen Studio и Certificate Manager не нужны: скрипт делает то же, что Certificate Manager. Процесс повторяет открытый код Samsung ([Samsung/tizen-agent-skills](https://github.com/Samsung/tizen-agent-skills), Apache-2.0):

1. ключи RSA 2048 и запросы на сертификаты создаются на твоём ПК;
2. вход в аккаунт Samsung выполняется в браузере;
3. запросы подписывает сервис Samsung (`svdca.samsungqbe.com`);
4. результат сохраняется в `author.p12` и `distributor.p12`, которые читает Tizen CLI.

Закрытые ключи и пароль не покидают ПК: в Samsung уходят только запросы на подпись.

Проверено: сертификат, выпущенный скриптом, принят телевизором Samsung QE55Q77 при установке с NAS.

## Что нужно

- **Python 3.8+**: Windows — [python.org](https://www.python.org/downloads/) (при установке отметь «Add python.exe to PATH»), macOS/Linux — обычно уже есть.
- Пакет **cryptography**:
  ```sh
  python -m pip install cryptography
  ```
  (в Windows — `py -m pip install cryptography`)
- **Аккаунт Samsung**.
- **DUID** телевизора — см. ниже.

Скрипт: скачай [архив репозитория](https://github.com/JampireX/jellyfin-tizen/archive/refs/heads/master.zip), распакуй и открой папку `jellyfin-tizen-master/tools/certificate` (нужна целиком).

**Windows:** в папке `tools\certificate` кликни в адресную строку Проводника, набери `cmd` и нажми Enter — откроется командная строка в этой папке. Команды ниже запускай как `py …` вместо `python …`.

## 1. DUID телевизора

DUID — идентификатор ТВ, который записывается в сертификат. Есть два способа его получить.

**С NAS** (если ТВ уже настроен на NAS, IP хоста менять не нужно): в Container Manager — **Контейнер → jellyfin-tizen-updater → Терминал → Создать → bash**, или по SSH `sudo docker exec -it jellyfin-tizen-updater bash`, затем:
```sh
updater --duid
```
Выведет строки `IP_ТВ DUID` для телевизоров из `TV_IP`. Если образа Tizen SDK ещё нет, он скачается (~2 ГБ) и останется для установки. Без контейнера: `bash /volume1/docker/jellyfin-tizen/jellyfin-tizen-updater.sh --tv IP_ТВ --duid` (от root).

**С ПК напрямую**: на ТВ `Apps` → `12345` → **Host PC IP** = IP этого ПК → перезагрузить ТВ. Затем запусти скрипт с `--tv IP_ТВ` вместо `--duid`. После этого верни на ТВ IP NAS.

## 2. Выпуск сертификата

```sh
cd tools/certificate
python samsung-certificate.py --duid DUID_ТВ
```

1. Скрипт попросит придумать пароль: не короче 8 символов, с заглавными и строчными латинскими буквами и цифрой, без пробелов.
2. Откроется браузер: войди в аккаунт Samsung. Если браузер не открылся, скрипт напечатает ссылку; открой её на этом же ПК. Ожидание до 5 минут.
3. Готовые файлы появятся в папке `jellyfin-tizen-certs/`:

| Файл | Что это |
|---|---|
| `author.p12` | сертификат автора с ключом |
| `distributor.p12` | сертификат дистрибьютора с ключом и DUID телевизоров |
| `device-profile.xml` | профиль устройств от Samsung |
| `passwords.env` | пароль (`CERT_PASSWORD=...`) |
| `author.crt`, `distributor.crt` | те же сертификаты без ключей, для справки |

Несколько ТВ сразу: `--duid DUID1 --duid DUID2`.

## 3. На NAS

Скопируй `author.p12`, `distributor.p12`, `device-profile.xml` и `passwords.env` в `/volume1/docker/jellyfin-tizen/certs` (File Station → `docker/jellyfin-tizen/certs`). Дальше — [tools/dsm](../dsm/README.md).

Если на ТВ уже стоит Jellyfin с другим сертификатом (из магазина или от прежней сборки), установка упадёт с `Author certificate not match`: выполни в терминале контейнера `updater --reinstall` — он удалит старое приложение и поставит новое (вход в Jellyfin на ТВ придётся повторить).

## Добавить телевизор

```sh
python samsung-certificate.py --duid DUID_НОВОГО_ТВ
```
Нужен тот же пароль. Сертификат автора остаётся прежним, а DUID уже записанных ТВ переносятся в новый сертификат дистрибьютора. На NAS замени `distributor.p12` и `device-profile.xml`. Переустанавливать приложение на старых ТВ не нужно.

## Срок действия

Сертификаты Samsung действуют около года; даты скрипт печатает в конце.
- **Истёк сертификат дистрибьютора**: запусти скрипт ещё раз с теми же DUID.
- **Истёк сертификат автора**: запусти с `--new-author`. Старый файл сохранится как `author.p12.old`. Затем замени файлы на NAS и один раз выполни в контейнере `updater --reinstall`: приложение, подписанное другим автором, ТВ поверх старого не ставит.

## Параметры

| Параметр | |
|---|---|
| `--duid DUID` | DUID телевизора (можно несколько) |
| `--tv IP` | прочитать DUID с ТВ по `sdb` (Host PC IP на ТВ = этот ПК) |
| `--out DIR` | папка для файлов (по умолчанию `jellyfin-tizen-certs`) |
| `--name NAME` | имя автора в сертификате (по умолчанию `Jellyfin`) |
| `--new-author` | выпустить новый сертификат автора |
| `--no-browser` | не открывать браузер, только напечатать ссылку |
| `--insecure` | не проверять TLS-сертификат сервиса Samsung (если сеть его подменяет) |

Пароль можно передать через переменную `TIZEN_CERT_PASSWORD` вместо ввода.

## Безопасность

В `.p12` лежат закрытые ключи, в `passwords.env` — пароль. Не публикуй и не коммить эти файлы. В `.gitignore` репозитория `jellyfin-tizen-certs/`, `*.p12` и `passwords.env` уже исключены.

## Ошибки

| Сообщение | Что делать |
|---|---|
| `Samsung refused the request (HTTP 403)` | Сервис Samsung ограничивает частоту запросов: подожди и повтори |
| `No login within 5 minutes` | Войди в аккаунт в открывшемся окне быстрее или открой напечатанную ссылку |
| `Wrong password for the existing keystore` | В папке уже есть сертификат автора с другим паролем: введи тот пароль, используй другую `--out` или `--new-author` |
| `Can't connect to the TV …` | Для `--tv`: Host PC IP на ТВ должен быть IP этого ПК, после смены — перезагрузка ТВ. Или возьми DUID с NAS |
| `Can't reach https://svdca.samsungqbe.com … (try --insecure …)` | Сеть подменяет TLS (корпоративный прокси, антивирус): попробуй `--insecure` |
| `The 'cryptography' package is required` после установки | Скрипт запустил другой Python, чем тот, куда ставился пакет (на ПК их несколько). Выполни команду, которую скрипт напечатал под сообщением, или запусти той же версией: `py -3.12 samsung-certificate.py …` |
| `'py' не является внутренней или внешней командой` | Python не установлен или без «Add python.exe to PATH»: переустанови с этой галочкой и открой новое окно `cmd` |
