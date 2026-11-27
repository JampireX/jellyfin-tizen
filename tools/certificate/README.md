# Сертификат Samsung без Tizen Studio

> **Windows: есть готовая программа с окном**, Python не нужен. Скачай `jellyfin-tizen-certificate.exe` из [релизов `certificate-app-v…`](https://github.com/JampireX/jellyfin-tizen/releases?q=certificate-app&expanded=true) и запусти: она делает то же, что этот скрипт, и пишет такие же файлы (можно сразу в папку на NAS). Инструкция: [tools/certificate-app](../certificate-app/README.md).

`samsung-certificate.py` выпускает сертификат Samsung (author + distributor) для установки Jellyfin на телевизоры Samsung. Tizen Studio и Certificate Manager не нужны: скрипт делает то же, что Certificate Manager. Процесс повторяет открытый код Samsung ([Samsung/tizen-agent-skills](https://github.com/Samsung/tizen-agent-skills), Apache-2.0):

1. ключи RSA 2048 и запросы на сертификаты создаются на твоём ПК;
2. вход в аккаунт Samsung выполняется в браузере;
3. запросы подписывает сервис Samsung (`svdca.samsungqbe.com`);
4. результат сохраняется в `author.p12` и `distributor.p12`, которые читает Tizen CLI.

Закрытые ключи и пароль не покидают ПК: в Samsung уходят только запросы на подпись.

Проверено: сертификат, выпущенный скриптом, принят телевизором Samsung QE55Q77 при установке с NAS.

## Что нужно

- **Python 3.8+**:
  - Windows — [python.org](https://www.python.org/downloads/) (при установке отметь «Add python.exe to PATH»);
  - macOS — `python3` с [python.org](https://www.python.org/downloads/) или из Command Line Tools (macOS предложит их установить при первом запуске `python3`);
  - Linux — `python3` обычно уже есть.

  Команды `python` в macOS 12.3+ и в Debian/Ubuntu нет, поэтому ниже везде `python3`.
- Пакет **cryptography** 40 или новее:
  - Windows:
    ```bat
    py -m pip install cryptography
    ```
  - macOS/Linux — в виртуальное окружение (venv). `pip install` в системный Python в Debian 12, Ubuntu 23.04+ и Homebrew падает с `externally-managed-environment`, а пакет `python3-cryptography` из дистрибутива обычно слишком старый:
    ```sh
    python3 -m venv ~/jellyfin-tizen-venv
    ~/jellyfin-tizen-venv/bin/python -m pip install cryptography
    ```
    Если `python3 -m venv` пишет `ensurepip is not available` (Debian/Ubuntu), выполни `sudo apt install python3-venv` и повтори.
- **Аккаунт Samsung**.
- **DUID** телевизора — см. ниже.

Скрипт: скачай [архив репозитория](https://github.com/JampireX/jellyfin-tizen/archive/refs/heads/master.zip), распакуй и открой папку `jellyfin-tizen-master/tools/certificate` (нужна целиком).

**Windows:** в папке `tools\certificate` кликни в адресную строку Проводника, набери `cmd` и нажми Enter — откроется командная строка в этой папке. Команды ниже запускай как `py …` вместо `python3 …`.

**macOS/Linux:** перед командами ниже выполни в окне терминала `source ~/jellyfin-tizen-venv/bin/activate` (в каждом новом окне заново): тогда `python3` — это Python из venv, с cryptography.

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
python3 samsung-certificate.py --duid DUID_ТВ
```

1. Скрипт напишет `No author.p12 in …: a NEW author certificate is created there` с полным путём к папке и попросит придумать пароль: не короче 8 символов, с заглавными и строчными латинскими буквами и цифрой, без пробелов и без `=` в конце.
2. Откроется браузер: войди в аккаунт Samsung. Если браузер не открылся, скрипт напечатает ссылку; открой её на этом же ПК. Ожидание до 5 минут.
3. Готовые файлы появятся в папке `jellyfin-tizen-certs/` внутри текущей папки (полный путь скрипт печатает в строке `Done:`):

| Файл | Что это |
|---|---|
| `author.p12` | сертификат автора с ключом |
| `distributor.p12` | сертификат дистрибьютора с ключом и DUID телевизоров |
| `distributor.crt` | сертификат дистрибьютора без ключа: по нему следующий запуск узнаёт уже записанные ТВ |
| `device-profile.xml` | профиль устройств от Samsung |
| `passwords.env` | пароль (`CERT_PASSWORD=...`) |
| `author.crt` | сертификат автора без ключа, для справки |

Несколько ТВ сразу: `--duid DUID1 --duid DUID2`.

**Сохрани папку `jellyfin-tizen-certs` целиком**: она нужна, чтобы потом добавить ТВ или продлить сертификат. Без неё скрипт выпустит новый сертификат автора, и приложение на всех ТВ придётся переустановить.

## 3. На NAS

Скопируй `author.p12`, `distributor.p12`, `distributor.crt`, `device-profile.xml` и `passwords.env` в `/volume1/docker/jellyfin-tizen/certs` (File Station → `docker/jellyfin-tizen/certs`). Сам updater `distributor.crt` не читает, но с ним папку сертификата можно восстановить с NAS. Дальше — [tools/dsm](../dsm/README.md).

Если на ТВ уже стоит Jellyfin с другим сертификатом (из магазина или от прежней сборки), установка упадёт с `Author certificate not match`: выполни в терминале контейнера `updater --reinstall` — он удалит старое приложение и поставит новое (вход в Jellyfin на ТВ придётся повторить).

## Добавить телевизор

Запусти скрипт с той же папкой сертификата, что и в первый раз: по умолчанию это `jellyfin-tizen-certs` в текущей папке, другую укажи через `--out`.
```sh
python3 samsung-certificate.py --duid DUID_НОВОГО_ТВ
```
Нужен тот же пароль. Сертификат автора остаётся прежним (`Keeping the author certificate …`), а DUID уже записанных ТВ берутся из `distributor.crt` или `distributor.p12` и переносятся в новый сертификат дистрибьютора: скрипт печатает их в строке `TVs in the existing …`. На NAS замени `distributor.p12`, `distributor.crt` и `device-profile.xml`. Переустанавливать приложение на старых ТВ не нужно.

Если папки больше нет (например, архив скачан заново), скопируй с NAS все файлы из `certs` в новую папку `jellyfin-tizen-certs` и запусти скрипт с ней.

Проверь, что напечатал скрипт:
- `No author.p12 in …: a NEW author certificate is created there` — в этой папке нет сертификата автора, и скрипт выпустит новый. Если ты хотел добавить ТВ, прерви его (Ctrl+C) и укажи правильную папку через `--out`. С новым сертификатом автора на NAS заменяются все файлы, а приложение на ТВ нужно один раз переустановить (`updater --reinstall`).
- `WARNING: No distributor.crt or distributor.p12 in …` — сертификат автора есть, а старые ТВ скрипту неизвестны: в новый сертификат попадут только ТВ из этой команды. Перечисли все ТВ через `--duid`.

## Срок действия

Сертификаты Samsung действуют около года; даты скрипт печатает в конце.
- **Истёк сертификат дистрибьютора**: запусти скрипт ещё раз с той же папкой, ТВ возьмутся из неё.
- **Истёк сертификат автора**: запусти с `--new-author`. Старый файл сохранится как `author.p12.old`, ТВ возьмутся из `distributor.crt`. Затем замени файлы на NAS и один раз выполни в контейнере `updater --reinstall`: приложение, подписанное другим автором, ТВ поверх старого не ставит.

## Параметры

| Параметр | |
|---|---|
| `--duid DUID` | DUID телевизора (можно несколько) |
| `--tv IP` | прочитать DUID с ТВ по `sdb` (Host PC IP на ТВ = этот ПК) |
| `--out DIR` | папка для файлов (по умолчанию `jellyfin-tizen-certs` в текущей папке) |
| `--name NAME` | имя автора в сертификате (по умолчанию `Jellyfin`; до 64 латинских букв или до 32 кириллических) |
| `--new-author` | выпустить новый сертификат автора |
| `--no-browser` | не открывать браузер, только напечатать ссылку |
| `--insecure` | не проверять TLS-сертификат сервиса Samsung. Крайняя мера: токен входа уйдёт без проверки сервера (см. «Ошибки») |

Пароль можно передать через переменную `TIZEN_CERT_PASSWORD` вместо ввода.

## Безопасность

В `.p12` лежат закрытые ключи, в `passwords.env` — пароль. Не публикуй и не коммить эти файлы. В `.gitignore` репозитория `jellyfin-tizen-certs/`, `*.p12` и `passwords.env` уже исключены.

В macOS/Linux скрипт создаёт эти файлы доступными только тебе. В Windows права файлов наследуются от папки, и скрипт их не меняет: держи папку в своём профиле (например, в «Документах»), а не в общей папке или на общем диске.

## Ошибки

| Сообщение | Что делать |
|---|---|
| `Samsung refused the request (HTTP 403)` | Сервис Samsung ограничивает частоту запросов: подожди и повтори |
| `No login within 5 minutes` | Войди в аккаунт в открывшемся окне быстрее или открой напечатанную ссылку |
| `Samsung didn't accept the login (HTTP 401 …)` | Вход не удался или устарел: запусти скрипт снова и войди |
| `Wrong password for the existing keystore` | В папке уже есть сертификат автора с другим паролем: введи тот пароль, используй другую `--out` или `--new-author` |
| `distributor.p12 in … doesn't open with this password` | `distributor.p12` в папке с другим паролем, и какие ТВ в нём, неизвестно: введи его пароль, положи рядом `distributor.crt`, выпущенный вместе с ним, или убери `distributor.p12` из папки и перечисли все ТВ через `--duid` |
| `The distributor certificate from Samsung lacks the TVs …` | Samsung не записал эти DUID: проверь их и повтори. Файлы не изменены |
| `Can't write the files in …` | Файл открыт в другой программе или папка только для чтения: закрой программу и повтори. Если написано `Nothing was changed`, прежние файлы целы |
| `Can't connect to the TV …` | Для `--tv`: Host PC IP на ТВ должен быть IP этого ПК, после смены — перезагрузка ТВ. Или возьми DUID с NAS |
| `Can't reach https://svdca.samsungqbe.com … CERTIFICATE_VERIFY_FAILED` | Чаще всего у Python нет корневых сертификатов. Python с python.org на macOS: запусти «Install Certificates.command» (Программы → Python 3.x) или установи certifi командой, которую напечатал скрипт. Другая причина — антивирус или прокси подменяет TLS: отключи в нём проверку HTTPS или попробуй другую сеть. `--insecure` — только в крайнем случае: токен входа уйдёт без проверки сервера |
| `The 'cryptography' package is required` после установки | Скрипт запустил другой Python, чем тот, куда ставился пакет (на ПК их несколько). Выполни команды, которые скрипт напечатал под сообщением, или запусти той же версией: `py -3.12 samsung-certificate.py …`. В macOS/Linux — не забыл `source ~/jellyfin-tizen-venv/bin/activate`? |
| `cryptography 40 or newer is required` | Пакет слишком старый (часто — из дистрибутива Linux): поставь свежий в venv, см. «Что нужно» |
| `error: externally-managed-environment` при `pip install` | Системный Python не даёт ставить пакеты: поставь cryptography в venv, см. «Что нужно» |
| `'py' не является внутренней или внешней командой` | Python не установлен или без «Add python.exe to PATH»: переустанови с этой галочкой и открой новое окно `cmd` |
