import { useSyncExternalStore } from 'react';

// `msg.<code>` translate the messages of the Rust side (core/src/message.rs has the English ones;
// a Rust test checks that every code is here in both languages).
export const STRINGS = {
  ru: {
    'app.title': 'Сертификат Samsung для Jellyfin',
    'app.subtitle':
      'Выпускает сертификаты автора и дистрибьютора для установки Jellyfin на телевизоры Samsung, без Tizen Studio. Ключи и пароль не покидают этот компьютер: в Samsung уходят только запросы на подпись.',

    'folder.title': 'Папка для файлов',
    'folder.placeholder': 'Например, C:\\Users\\Вы\\jellyfin-tizen-certs',
    'folder.browse': 'Обзор…',
    'folder.dialog': 'Папка для сертификата',
    'folder.hint':
      'Можно сразу выбрать папку на NAS, например \\\\hub\\docker\\jellyfin-tizen\\certs: тогда ничего не нужно копировать.',
    'folder.checking': 'Проверяю папку…',
    'folder.missing': 'Папки ещё нет: она будет создана.',
    'folder.author': 'Сертификат автора {subject} действует до {date}.',
    'folder.author_expired': 'Сертификат автора истёк {date}: отметьте «Новый сертификат автора».',
    'folder.author_p12_only': 'Есть author.p12 (без author.crt): он будет проверен по паролю.',
    'folder.distributor': 'Сертификат дистрибьютора действует до {date}.',
    'folder.distributor_expired': 'Сертификат дистрибьютора истёк {date}: выпустите его заново с теми же телевизорами.',
    'folder.tvs': 'Телевизоры в нём: {duids}.',
    'folder.new_author':
      'В папке {folder} нет author.p12: будет создан НОВЫЙ сертификат автора. Если Jellyfin уже стоит на телевизорах с другим сертификатом автора, приложение придётся переустановить.',
    'folder.new_author_requested':
      'Будет создан НОВЫЙ сертификат автора, прежний сохранится как author.p12.old. Приложение на телевизорах придётся один раз переустановить.',
    'folder.tvs_unknown':
      'В папке есть author.p12, но нет distributor.crt и distributor.p12: телевизоры прежнего сертификата неизвестны. Укажите все телевизоры заново.',
    'folder.duids_from_p12': 'distributor.crt нет: телевизоры прежнего сертификата будут прочитаны из distributor.p12 по паролю.',
    'folder.crt_unreadable': 'distributor.crt не читается: телевизоры будут взяты из distributor.p12 (по паролю), а без него неизвестны.',

    'tvs.title': 'Телевизоры',
    'tvs.kept': 'Остаются из прежнего сертификата:',
    'tvs.label': 'DUID телевизоров',
    'tvs.placeholder': 'DUID телевизора',
    'tvs.add': 'Добавить DUID',
    'tvs.remove': 'Убрать',
    'tvs.duplicate': 'Этот DUID уже есть',
    'tvs.count': 'Телевизоров в сертификате: {count} из {max} возможных.',
    'tvs.ip_label': 'Или прочитать DUID с телевизора',
    'tvs.ip_placeholder': 'IP телевизора, например 192.168.1.50',
    'tvs.read': 'Прочитать',
    'tvs.read_ok': 'DUID {duid} добавлен.',
    'tvs.ip_hint':
      'На телевизоре: Apps → 12345 → Developer Mode On, Host PC IP = IP этого компьютера, затем перезагрузите телевизор. После выпуска верните там IP NAS.',
    'tvs.nas_hint': 'Если телевизор уже настроен на NAS, DUID проще узнать там: updater --duid в терминале контейнера jellyfin-tizen-updater.',

    'cert.title': 'Сертификат',
    'cert.new_author': 'Новый сертификат автора',
    'cert.new_author_hint':
      'Нужен, только если сертификат автора истёк или потерян пароль. Старый author.p12 сохранится как author.p12.old, приложение на телевизорах придётся переустановить.',
    'cert.name': 'Имя автора в сертификате',
    'cert.password_new': 'Пароль нового сертификата',
    'cert.password_existing': 'Пароль сертификата в папке (author.p12)',
    'cert.repeat': 'Повторите пароль',
    'cert.show': 'Показать пароль',
    'cert.hide': 'Скрыть пароль',
    'cert.mismatch': 'Пароли не совпадают',
    'cert.password_note': 'Пароль запишется в passwords.env рядом с сертификатом: он нужен NAS для подписи приложения.',
    'rule.length': 'не короче 8 символов',
    'rule.upper': 'заглавная латинская буква',
    'rule.lower': 'строчная латинская буква',
    'rule.digit': 'цифра',
    'rule.charset': 'только латиница, цифры и символы, без пробелов',
    'rule.trailing': 'не заканчивается на «=»',
    'cert.advanced': 'Дополнительно',
    'cert.insecure': 'Не проверять TLS-сертификат Samsung',
    'cert.insecure_hint': 'Только если антивирус или прокси подменяет HTTPS и выпуск падает с ошибкой TLS.',

    'action.issue': 'Выпустить сертификат',
    'action.cancel': 'Отмена',
    'action.need_folder': 'Выберите папку.',
    'action.need_tv': 'Добавьте хотя бы один телевизор.',
    'action.need_password': 'Введите пароль.',
    'action.fix_tv': 'Исправьте DUID.',

    'progress.title': 'Выпуск',
    'stage.prepare': 'Подготовка',
    'stage.login': 'Вход в Samsung',
    'stage.author': 'Автор',
    'stage.distributor': 'Дистрибьютор',
    'stage.write': 'Запись файлов',
    'login.wait':
      'Войдите в аккаунт Samsung в браузере: он должен открыться сам. Ожидание до {minutes} минут. Если браузер не открылся, откройте эту ссылку на этом же компьютере:',
    'login.open': 'Открыть',
    'login.copy': 'Копировать',
    'login.copied': 'Скопировано',
    'progress.cancelled': 'Отменено. Файлы в папке не изменены.',
    'progress.unchanged': 'Файлы в папке не изменены.',

    'result.title': 'Готово',
    'result.folder': 'Папка',
    'result.open': 'Открыть папку',
    'result.files': 'Записаны',
    'result.author': 'Сертификат автора действует до {date}',
    'result.author_kept': 'прежний',
    'result.distributor': 'Сертификат дистрибьютора действует до {date}',
    'result.tvs': 'Телевизоры',
    'result.nas':
      'На NAS нужны {files}: в папке /volume1/docker/jellyfin-tizen/certs (File Station → docker/jellyfin-tizen/certs). Если вы выпускали прямо в эту папку на NAS, всё уже на месте.',
    'result.new_author':
      'Сертификат автора новый: один раз выполните на NAS updater --reinstall в терминале контейнера jellyfin-tizen-updater, иначе установка упадёт с «Author certificate not match».',
    'result.backup': 'Прежний author.p12 сохранён как author.p12.old.',
    'result.add_tv': 'Чтобы позже добавить телевизор, выберите эту же папку, введите тот же пароль и добавьте DUID.',

    'what.author': 'автора',
    'what.distributor': 'дистрибьютора',
    'what.key': 'ключ',
    'what.certificate request': 'запрос на сертификат',
    'what.name': 'имя',
    'what.keystore': 'хранилище ключей',
    'what.test certificate': 'тестовый сертификат',

    'msg.cancelled': 'Отменено',
    'msg.internal': 'Внутренняя ошибка: {detail}',
    'msg.busy': 'Сертификат уже выпускается',
    'msg.open.failed': 'Не удалось открыть {target}: {detail}',
    'msg.duid.invalid': 'Неверный DUID «{value}»: допустимы латинские буквы, цифры и символы # . - : =',
    'msg.duid.too_many': 'Слишком много DUID: {count} (не больше {max})',
    'msg.duid.not_printed': 'Телевизор не вывел DUID',
    'msg.duid.none': 'Не указан телевизор: добавьте DUID или прочитайте его с телевизора по IP',
    'msg.sdb.no_host': 'Введите IP-адрес телевизора',
    'msg.sdb.connect':
      'Не удалось подключиться к телевизору {host}:{port} ({detail}). Включите Developer Mode и укажите в Host PC IP адрес этого компьютера (Apps → 12345), затем перезагрузите телевизор.',
    'msg.sdb.timeout': 'Телевизор не ответил вовремя',
    'msg.sdb.closed': 'Телевизор закрыл соединение',
    'msg.sdb.closed_detail': 'Телевизор закрыл соединение: {detail}',
    'msg.sdb.auth': 'Телевизор запросил аутентификацию по ключу adb, она не поддерживается',
    'msg.sdb.handshake': 'Неожиданный ответ телевизора при подключении',
    'msg.sdb.invalid': 'Неверные данные от телевизора',
    'msg.sdb.refused': 'Телевизор отказал в сервисе «{service}»',
    'msg.password.rules': 'Пароль: не короче 8 символов, с заглавными и строчными латинскими буквами и цифрой',
    'msg.password.charset': 'В пароле допустимы только латинские буквы, цифры и символы, без пробелов',
    'msg.password.trailing_equals': 'Пароль не должен заканчиваться на «=»: старые версии updater на NAS его отрезают',
    'msg.password.mismatch': 'Пароли не совпадают',
    'msg.password.empty': 'Введите пароль сертификата в папке',
    'msg.name.invalid': 'Имя автора: от 1 до 64 символов без управляющих (64 байта в UTF-8: не больше 32 русских букв)',
    'msg.folder.empty': 'Выберите папку для файлов сертификата',
    'msg.folder.not_dir': '{folder} не папка',
    'msg.folder.create': 'Не удалось создать папку {folder}: {detail}',
    'msg.folder.write': 'Нет записи в папку {folder}: {detail}',
    'msg.file.is_dir': '{file} — папка, а не файл',
    'msg.files.write':
      'Не удалось записать файлы в {folder}: {detail}. Ничего не изменено: закройте программы, которые открыли эти файлы, проверьте права на папку и повторите',
    'msg.files.mixed': 'Не удалось записать файлы в {folder}: {detail}. Часть файлов теперь от разных выпусков, исправьте вручную: {failed}',
    'msg.keystore.wrong_password': 'Неверный пароль для {file} в папке',
    'msg.keystore.empty': 'В {file} нет ключа или сертификата',
    'msg.keystore.read': 'Не удалось прочитать {file}: {detail}',
    'msg.keystore.distributor_password':
      'distributor.p12 в {folder} не открывается этим паролем, поэтому его телевизоры неизвестны. Введите его пароль, положите рядом distributor.crt, выпущенный вместе с ним, или уберите distributor.p12 из папки и перечислите все телевизоры',
    'msg.distributor.unreadable':
      'distributor.crt в {folder} не читается, поэтому его телевизоры неизвестны. Уберите его из папки и перечислите все телевизоры',
    'msg.author.expired':
      'Сертификат автора истёк {date}: отметьте «Новый сертификат автора» (потом переустановите приложение на телевизорах)',
    'msg.ca.read': 'Не удалось прочитать сертификат Samsung CA {file}: {detail}',
    'msg.ca.modified': 'Сертификат Samsung CA {file} изменён (отпечаток не совпадает)',
    'msg.crypto': 'Не удалось создать {what}: {detail}',
    'msg.issued.not_cert': 'Samsung ответил без сертификата {what}: {answer}',
    'msg.issued.other_key': 'Сертификат {what} от Samsung выдан для другого ключа',
    'msg.issued.unexpected_ca': 'Сертификат {what} выдан неизвестным центром сертификации: {issuer}',
    'msg.issued.missing_duids': 'В сертификате дистрибьютора от Samsung нет телевизоров: {duids}',
    'msg.profile.not_xml': 'Samsung ответил на {path} без профиля устройств: {detail}',
    'msg.login.no_port': 'Нет свободного порта для входа ({first}–{last}): закройте другие копии программы',
    'msg.login.no_code': 'Вход в Samsung не вернул код',
    'msg.login.bad_answer': 'Неожиданный ответ Samsung при входе',
    'msg.login.no_token': 'Вход в Samsung не вернул токен',
    'msg.login.timeout': 'Вход не выполнен за {minutes} минут',
    'msg.http.forbidden': 'Samsung отклонил запрос (HTTP 403): слишком много запросов, повторите позже',
    'msg.http.status': 'Samsung ответил HTTP {status} на {path}: {detail}',
    'msg.http.unauthorized': 'Samsung не принял вход (HTTP 401: {detail}): выпустите ещё раз и войдите заново',
    'msg.http.unauthorized_plain': 'Samsung не принял вход (HTTP 401): выпустите ещё раз и войдите заново',
    'msg.http.unreachable': 'Нет связи с {url}: {detail}',
    'msg.http.tls':
      'Нет связи с {url}: TLS-сертификат соединения не проходит проверку ({detail}). Вероятно, HTTPS подменяет антивирус или прокси: отключите в нём проверку HTTPS или подключитесь к другой сети. Только в крайнем случае отметьте «Не проверять TLS-сертификат Samsung» в разделе «Дополнительно» (тогда токен входа уйдёт без проверки сервера)',
    'msg.http.timeout': '{url} не ответил за {seconds} с',
    'msg.http.read': 'Ответ {url} оборвался: {detail}',
    'msg.http.empty': 'Пустой ответ Samsung на {path}',
    'msg.note.folder': 'Папка: {folder}',
    'msg.note.keep_author': 'Сертификат автора остаётся прежним: {file} (действует до {date})',
    'msg.note.new_author':
      'В {folder} нет author.p12: там создаётся НОВЫЙ сертификат автора. Jellyfin, установленный на телевизорах с другим сертификатом автора, придётся один раз переустановить (updater --reinstall на NAS)',
    'msg.note.replace_author':
      'Сертификат автора {file} заменяется (прежний сохранится как author.p12.old): приложение на телевизорах придётся один раз переустановить (updater --reinstall на NAS)',
    'msg.note.tvs_unknown':
      'В {folder} нет distributor.crt и distributor.p12: телевизоры прежнего сертификата неизвестны. В новый сертификат дистрибьютора попадут только указанные сейчас',
    'msg.note.p12_other_password': 'distributor.p12 не открывается этим паролем, телевизоры взяты из distributor.crt',
    'msg.note.crt_unreadable': 'distributor.crt не читается, телевизоры взяты из distributor.p12',
    'msg.note.previous_left': 'Прежний {file} остался как {backup}',
    'msg.note.old_duids': 'Телевизоры в прежнем {source}: {duids}',
    'msg.note.duids': 'Телевизоры в сертификате дистрибьютора: {duids}',
    'msg.note.keys': 'Создаю ключи и запросы на сертификаты',
    'msg.note.login': 'Войдите в аккаунт Samsung в браузере (ожидание до {minutes} мин).',
    'msg.note.logged_in': 'Вход выполнен: {who}',
    'msg.note.request_author': 'Запрашиваю сертификат автора',
    'msg.note.request_distributor': 'Запрашиваю сертификат дистрибьютора',
    'msg.note.checked': 'Сертификаты проверены: выданы Samsung для этих ключей и телевизоров',
    'msg.note.backup_author': 'Прежний author.p12 сохранён как author.p12.old',
    'msg.note.written': 'Записан {file}',
    'msg.note.done': 'Готово: {folder}',
  },
  en: {
    'app.title': 'Samsung certificate for Jellyfin',
    'app.subtitle':
      'Issues the author and distributor certificates for installing Jellyfin on Samsung TVs, without Tizen Studio. The keys and the password stay on this computer: Samsung only gets the signing requests.',

    'folder.title': 'Folder for the files',
    'folder.placeholder': 'For example C:\\Users\\You\\jellyfin-tizen-certs',
    'folder.browse': 'Browse…',
    'folder.dialog': 'Folder for the certificate',
    'folder.hint':
      'You can pick the folder on the NAS right away, e.g. \\\\hub\\docker\\jellyfin-tizen\\certs: then nothing needs to be copied.',
    'folder.checking': 'Checking the folder…',
    'folder.missing': "The folder doesn't exist yet: it will be created.",
    'folder.author': 'Author certificate {subject} is valid until {date}.',
    'folder.author_expired': 'The author certificate expired on {date}: tick "New author certificate".',
    'folder.author_p12_only': 'author.p12 is there (without author.crt): it is checked with the password.',
    'folder.distributor': 'Distributor certificate is valid until {date}.',
    'folder.distributor_expired': 'The distributor certificate expired on {date}: issue it again with the same TVs.',
    'folder.tvs': 'TVs in it: {duids}.',
    'folder.new_author':
      'There is no author.p12 in {folder}: a NEW author certificate is created. If Jellyfin is already on the TVs with another author certificate, the app must be reinstalled.',
    'folder.new_author_requested':
      'A NEW author certificate is created, the old one is kept as author.p12.old. The app must be reinstalled on the TVs once.',
    'folder.tvs_unknown':
      'author.p12 is there, but neither distributor.crt nor distributor.p12: the TVs of the old certificate are unknown. List all TVs again.',
    'folder.duids_from_p12': 'No distributor.crt: the TVs of the old certificate are read from distributor.p12 with the password.',
    'folder.crt_unreadable': "distributor.crt can't be read: the TVs are taken from distributor.p12 (with the password), without it they are unknown.",

    'tvs.title': 'TVs',
    'tvs.kept': 'Kept from the existing certificate:',
    'tvs.label': 'DUIDs of the TVs',
    'tvs.placeholder': 'DUID of a TV',
    'tvs.add': 'Add DUID',
    'tvs.remove': 'Remove',
    'tvs.duplicate': 'This DUID is already there',
    'tvs.count': 'TVs in the certificate: {count} of at most {max}.',
    'tvs.ip_label': 'Or read the DUID from the TV',
    'tvs.ip_placeholder': 'IP of the TV, e.g. 192.168.1.50',
    'tvs.read': 'Read',
    'tvs.read_ok': 'DUID {duid} added.',
    'tvs.ip_hint':
      'On the TV: Apps → 12345 → Developer Mode On, Host PC IP = the IP of this computer, then restart the TV. Afterwards set the NAS IP there again.',
    'tvs.nas_hint': 'If the TV is already set up for the NAS, get the DUID there: updater --duid in the terminal of the jellyfin-tizen-updater container.',

    'cert.title': 'Certificate',
    'cert.new_author': 'New author certificate',
    'cert.new_author_hint':
      'Only if the author certificate expired or its password is lost. The old author.p12 is kept as author.p12.old, the app must be reinstalled on the TVs.',
    'cert.name': 'Author name in the certificate',
    'cert.password_new': 'Password of the new certificate',
    'cert.password_existing': 'Password of the certificate in the folder (author.p12)',
    'cert.repeat': 'Repeat the password',
    'cert.show': 'Show the password',
    'cert.hide': 'Hide the password',
    'cert.mismatch': "The passwords don't match",
    'cert.password_note': 'The password is written to passwords.env next to the certificate: the NAS needs it to sign the app.',
    'rule.length': 'at least 8 characters',
    'rule.upper': 'an upper case latin letter',
    'rule.lower': 'a lower case latin letter',
    'rule.digit': 'a digit',
    'rule.charset': 'only latin letters, digits and symbols, no spaces',
    'rule.trailing': 'doesn\'t end with "="',
    'cert.advanced': 'Advanced',
    'cert.insecure': "Don't verify Samsung's TLS certificate",
    'cert.insecure_hint': 'Only if an antivirus or a proxy intercepts HTTPS and issuing fails with a TLS error.',

    'action.issue': 'Issue the certificate',
    'action.cancel': 'Cancel',
    'action.need_folder': 'Choose a folder.',
    'action.need_tv': 'Add at least one TV.',
    'action.need_password': 'Enter the password.',
    'action.fix_tv': 'Fix the DUID.',

    'progress.title': 'Issuing',
    'stage.prepare': 'Preparing',
    'stage.login': 'Samsung login',
    'stage.author': 'Author',
    'stage.distributor': 'Distributor',
    'stage.write': 'Writing files',
    'login.wait':
      "Log in to your Samsung Account in the browser: it should open by itself. Waiting up to {minutes} minutes. If the browser didn't open, open this link on this computer:",
    'login.open': 'Open',
    'login.copy': 'Copy',
    'login.copied': 'Copied',
    'progress.cancelled': 'Cancelled. The files in the folder are unchanged.',
    'progress.unchanged': 'The files in the folder are unchanged.',

    'result.title': 'Done',
    'result.folder': 'Folder',
    'result.open': 'Open folder',
    'result.files': 'Written',
    'result.author': 'Author certificate valid until {date}',
    'result.author_kept': 'kept',
    'result.distributor': 'Distributor certificate valid until {date}',
    'result.tvs': 'TVs',
    'result.nas':
      'The NAS needs {files} in /volume1/docker/jellyfin-tizen/certs (File Station → docker/jellyfin-tizen/certs). If you issued straight into that NAS folder, everything is in place.',
    'result.new_author':
      'The author certificate is new: run updater --reinstall once in the terminal of the jellyfin-tizen-updater container on the NAS, otherwise the install fails with "Author certificate not match".',
    'result.backup': 'The old author.p12 is kept as author.p12.old.',
    'result.add_tv': 'To add a TV later, choose the same folder, enter the same password and add the DUID.',

    'msg.cancelled': 'Cancelled',
    'msg.internal': 'Internal error: {detail}',
    'msg.busy': 'A certificate is already being issued',
    'msg.open.failed': "Can't open {target}: {detail}",
    'msg.duid.invalid': 'Invalid DUID "{value}": use latin letters, digits and # . - : =',
    'msg.duid.too_many': 'Too many DUIDs: {count} (at most {max})',
    'msg.duid.not_printed': 'The TV printed no DUID',
    'msg.duid.none': 'No TV given: add the DUID of a TV or read it from the TV by its IP',
    'msg.sdb.no_host': 'Enter the IP address of the TV',
    'msg.sdb.connect':
      "Can't connect to the TV {host}:{port} ({detail}). Turn on Developer Mode and set Host PC IP to the IP of this computer (Apps → 12345), then restart the TV.",
    'msg.sdb.timeout': "The TV didn't answer in time",
    'msg.sdb.closed': 'The TV closed the connection',
    'msg.sdb.closed_detail': 'The TV closed the connection: {detail}',
    'msg.sdb.auth': 'The TV asked for adb-style key authentication, which is not supported',
    'msg.sdb.handshake': 'Unexpected answer from the TV to the handshake',
    'msg.sdb.invalid': 'Invalid data from the TV',
    'msg.sdb.refused': "The TV refused the '{service}' service",
    'msg.password.rules': 'The password needs at least 8 characters with upper and lower case letters and a digit',
    'msg.password.charset': 'Use only latin letters, digits and symbols in the password, without spaces',
    'msg.password.trailing_equals': 'The password must not end with "=": older NAS updaters cut it off',
    'msg.password.mismatch': "The passwords don't match",
    'msg.password.empty': 'Enter the password of the existing certificate',
    'msg.name.invalid':
      'The author name needs 1 to 64 characters without control characters (64 bytes in UTF-8: at most 32 Cyrillic letters)',
    'msg.folder.empty': 'Choose the folder for the certificate files',
    'msg.folder.not_dir': '{folder} is not a folder',
    'msg.folder.create': "Can't create the folder {folder}: {detail}",
    'msg.folder.write': "Can't write to the folder {folder}: {detail}",
    'msg.file.is_dir': '{file} is a folder, not a file',
    'msg.files.write':
      "Can't write the files in {folder}: {detail}. Nothing was changed: close the programs that use these files, check the folder's permissions and try again",
    'msg.files.mixed': "Can't write the files in {folder}: {detail}. Some files are mixed now, fix them by hand: {failed}",
    'msg.keystore.wrong_password': 'Wrong password for the existing keystore {file}',
    'msg.keystore.empty': 'The existing keystore {file} has no key or certificate',
    'msg.keystore.read': "Can't read the keystore {file}: {detail}",
    'msg.keystore.distributor_password':
      "distributor.p12 in {folder} doesn't open with this password, so the TVs in it are unknown. Use its password, put the distributor.crt created with it next to it, or move it out of the folder and list all TVs",
    'msg.distributor.unreadable':
      "distributor.crt in {folder} can't be read, so the TVs in it are unknown. Move it out of the folder and list all TVs",
    'msg.author.expired':
      'The author certificate expired on {date}: tick "New author certificate" (then reinstall the app on the TVs)',
    'msg.ca.read': "Can't read Samsung CA certificate {file}: {detail}",
    'msg.ca.modified': 'Samsung CA certificate {file} is modified (fingerprint mismatch)',
    'msg.crypto': "Can't create the {what}: {detail}",
    'msg.issued.not_cert': 'Samsung answered without a {what} certificate: {answer}',
    'msg.issued.other_key': 'The {what} certificate from Samsung is for another key',
    'msg.issued.unexpected_ca': 'The {what} certificate is issued by an unexpected CA: {issuer}',
    'msg.issued.missing_duids': 'The distributor certificate from Samsung lacks these TVs: {duids}',
    'msg.profile.not_xml': 'Samsung answered without a device profile to {path}: {detail}',
    'msg.login.no_port': 'No free port for the login callback ({first}-{last}): close other copies of the app',
    'msg.login.no_code': 'Samsung login returned no code',
    'msg.login.bad_answer': 'Unexpected login answer from Samsung',
    'msg.login.no_token': 'Samsung login returned no token',
    'msg.login.timeout': 'No login within {minutes} minutes',
    'msg.http.forbidden': 'Samsung refused the request (HTTP 403): too many requests, try again later',
    'msg.http.status': 'Samsung answered HTTP {status} to {path}: {detail}',
    'msg.http.unauthorized': "Samsung didn't accept the login (HTTP 401: {detail}): issue again and log in",
    'msg.http.unauthorized_plain': "Samsung didn't accept the login (HTTP 401): issue again and log in",
    'msg.http.unreachable': "Can't reach {url}: {detail}",
    'msg.http.tls':
      'Can\'t reach {url}: the TLS certificate of the connection can\'t be verified ({detail}). Likely an antivirus or a proxy intercepts HTTPS: turn off its HTTPS scanning or use another network. Only as a last resort tick "Don\'t verify Samsung\'s TLS certificate" under "Advanced" (the login token is then sent without checking the server)',
    'msg.http.timeout': 'No answer from {url} within {seconds} s',
    'msg.http.read': 'The answer from {url} broke off: {detail}',
    'msg.http.empty': 'Empty answer from Samsung to {path}',
    'msg.note.folder': 'Folder: {folder}',
    'msg.note.keep_author': 'Keeping the author certificate {file} (valid until {date})',
    'msg.note.new_author':
      'No author.p12 in {folder}: a NEW author certificate is created there. Jellyfin installed on the TVs with another author certificate must then be reinstalled once (updater --reinstall on the NAS)',
    'msg.note.replace_author':
      'Replacing the author certificate {file} (the old one is kept as author.p12.old): the app on the TVs must then be reinstalled once (updater --reinstall on the NAS)',
    'msg.note.tvs_unknown':
      'No distributor.crt or distributor.p12 in {folder}: the TVs of the existing certificate are unknown. Only the TVs given now go into the new distributor certificate',
    'msg.note.p12_other_password': "distributor.p12 doesn't open with this password, the TVs are taken from distributor.crt",
    'msg.note.crt_unreadable': "distributor.crt can't be read, the TVs are taken from distributor.p12",
    'msg.note.previous_left': 'The previous {file} is left as {backup}',
    'msg.note.old_duids': 'TVs in the existing {source}: {duids}',
    'msg.note.duids': 'TVs in the distributor certificate: {duids}',
    'msg.note.keys': 'Creating the keys and certificate requests',
    'msg.note.login': 'Log in to your Samsung Account in the browser (waiting up to {minutes} min).',
    'msg.note.logged_in': 'Logged in as {who}',
    'msg.note.request_author': 'Requesting the author certificate',
    'msg.note.request_distributor': 'Requesting the distributor certificate',
    'msg.note.checked': 'Checked the certificates: issued by Samsung for these keys and TVs',
    'msg.note.backup_author': 'The old author.p12 is kept as author.p12.old',
    'msg.note.written': 'Written: {file}',
    'msg.note.done': 'Done: {folder}',
  },
};

function systemLanguage() {
  const languages = typeof navigator !== 'undefined' ? navigator.languages || [navigator.language] : [];
  const first = String(languages[0] || 'ru').toLowerCase();
  // Russian by default, English for any other system language
  return first.startsWith('ru') || !first ? 'ru' : 'en';
}

let currentLanguage = systemLanguage();
const listeners = new Set();

export function getLanguage() {
  return currentLanguage;
}

export function setLanguage(lang) {
  const next = Object.prototype.hasOwnProperty.call(STRINGS, lang) ? lang : 'ru';
  if (next === currentLanguage) return;
  currentLanguage = next;
  listeners.forEach((fn) => fn(next));
}

function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const PLACEHOLDER = /\{(\w[\w ]*)\}/g;

function interpolate(template, params) {
  return template.replace(PLACEHOLDER, (match, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

export function t(key, params) {
  let value = STRINGS[currentLanguage][key];
  if (value === undefined) value = STRINGS.ru[key];
  if (value === undefined) value = key;
  return params ? interpolate(value, params) : value;
}

// A message of the Rust side ({ code, params, text }) in the UI language
export function tMessage(message) {
  if (!message) return '';
  const template = STRINGS[currentLanguage][`msg.${message.code}`];
  if (template === undefined) return message.text || message.code;
  const params = { ...(message.params || {}) };
  if (params.what !== undefined) {
    const what = STRINGS[currentLanguage][`what.${params.what}`];
    if (what !== undefined) params.what = what;
  }
  return interpolate(template, params);
}

export function useT() {
  useSyncExternalStore(subscribe, getLanguage, getLanguage);
  return t;
}

export function useLanguage() {
  return useSyncExternalStore(subscribe, getLanguage, getLanguage);
}
