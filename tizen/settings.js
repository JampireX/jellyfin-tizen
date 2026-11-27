/*
 * Client settings (Settings -> Client Settings in Jellyfin Web): video player, log upload, information about the TV.
 * A simple dialog navigated with the remote: Jellyfin Web moves the focus inside elements with the class
 * "focuscontainer"; the Return key closes it.
 */
(function (T) {
    'use strict';

    var BACK_KEYS = [10009, 27, 8, 461];

    var CSS = [
        '.tizenSettings{position:fixed;top:0;left:0;right:0;bottom:0;z-index:2000;background:rgba(0,0,0,.85);',
        'display:flex;align-items:center;justify-content:center;font-size:1.2em}',
        '.tizenSettingsDialog{width:60%;max-height:90%;overflow:auto;background:#202020;color:#fff;padding:1.5em 2em;border-radius:.3em}',
        '.tizenSettingsDialog h2{margin:0 0 .8em}',
        '.tizenSettingsItem{display:block;width:100%;margin:.4em 0;padding:.8em 1em;text-align:left;font:inherit;color:inherit;',
        'background:#303030;border:0;border-radius:.2em}',
        '.tizenSettingsItem:focus{background:#00a4dc;outline:0}',
        '.tizenSettingsItem[aria-disabled=true]{opacity:.6}',
        '.tizenSettingsInfo{margin-top:1em;font-size:.8em;opacity:.8;white-space:pre-line}',
        '.tizenSettingsStatus{margin-top:.8em;min-height:1.4em}'
    ].join('');

    T.addTexts('en', {
        settingsTitle: 'Client settings',
        settingsPlayer: 'Video player: {0}',
        settingsPlayerAuto: 'Auto (AVPlay on Tizen 9+, now: {0})',
        settingsPlayerAvplay: 'AVPlay (native player of the TV)',
        settingsPlayerHtml: 'HTML5 (Jellyfin Web)',
        settingsPlayerUnavailable: 'AVPlay is not available on this TV',
        settingsLogAuto: 'Send the log after playback errors: {0}',
        settingsOn: 'on',
        settingsOff: 'off',
        settingsSendLog: 'Send the log to the server',
        settingsSending: 'Sending…',
        settingsClose: 'Close',
        settingsInfo: 'App {0}\nTV {1}, Tizen {2}\nCodecs: {3}'
    });
    T.addTexts('ru', {
        settingsTitle: 'Настройки клиента',
        settingsPlayer: 'Видеоплеер: {0}',
        settingsPlayerAuto: 'Авто (AVPlay на Tizen 9+, сейчас: {0})',
        settingsPlayerAvplay: 'AVPlay (встроенный плеер ТВ)',
        settingsPlayerHtml: 'HTML5 (Jellyfin Web)',
        settingsPlayerUnavailable: 'AVPlay недоступен на этом ТВ',
        settingsLogAuto: 'Отправлять журнал при ошибках воспроизведения: {0}',
        settingsOn: 'вкл.',
        settingsOff: 'выкл.',
        settingsSendLog: 'Отправить журнал на сервер',
        settingsSending: 'Отправка…',
        settingsClose: 'Закрыть',
        settingsInfo: 'Приложение {0}\nТВ {1}, Tizen {2}\nКодеки: {3}'
    });

    var MODES = ['auto', 'avplay', 'html'];

    function playerLabel() {
        var mode = T.avplay.mode();

        if (mode === 'avplay') {
            return T.t('settingsPlayerAvplay');
        }

        if (mode === 'html') {
            return T.t('settingsPlayerHtml');
        }

        return T.t('settingsPlayerAuto', T.avplay.isEnabled() ? 'AVPlay' : 'HTML5');
    }

    var dialog = null;
    var previousFocus = null;

    function render() {
        var logAuto = T.logs.autoUploadEnabled();

        dialog.querySelector('.tizenSettingsPlayer').textContent = T.avplay.isAvailable()
            ? T.t('settingsPlayer', playerLabel())
            : T.t('settingsPlayer', T.t('settingsPlayerUnavailable'));
        dialog.querySelector('.tizenSettingsLog').textContent = T.t('settingsLogAuto', T.t(logAuto ? 'settingsOn' : 'settingsOff'));
        dialog.querySelector('.tizenSettingsInfo').textContent = T.t('settingsInfo',
            T.appInfo.appVersion, T.device.model() || '?', T.tizenVersion || '?', T.profile.report());
    }

    function setStatus(text) {
        dialog.querySelector('.tizenSettingsStatus').textContent = text;
    }

    function close() {
        if (!dialog) {
            return;
        }

        window.removeEventListener('keydown', onKeyDown, true);
        dialog.parentNode.removeChild(dialog);
        dialog = null;

        if (previousFocus && document.body.contains(previousFocus)) {
            previousFocus.focus();
        }
    }

    function onKeyDown(e) {
        if (BACK_KEYS.indexOf(e.keyCode) !== -1) {
            e.preventDefault();
            e.stopImmediatePropagation();
            close();
        }
    }

    // The button stays focusable while sending (a disabled button would lose the focus of the remote): it's marked and
    // further presses are ignored
    function sendLog(button) {
        if (button.getAttribute('aria-disabled') === 'true') {
            return;
        }

        var current = dialog;

        function finish(status) {
            button.removeAttribute('aria-disabled');

            if (dialog === current) {
                setStatus(status);
            }
        }

        button.setAttribute('aria-disabled', 'true');
        setStatus(T.t('settingsSending'));

        T.logs.upload('client settings').then(function (fileName) {
            finish(T.t('logSent', fileName));
        }, function (err) {
            finish(T.t('logNotSent', err.message));
        });
    }

    function onClick(e) {
        var button = e.target.closest ? e.target.closest('button') : null;

        if (!button) {
            return;
        }

        if (button.classList.contains('tizenSettingsPlayer')) {
            if (T.avplay.isAvailable()) {
                T.avplay.setMode(MODES[(MODES.indexOf(T.avplay.mode()) + 1) % MODES.length]);
            }
        } else if (button.classList.contains('tizenSettingsLog')) {
            T.settings.set('logUpload', T.logs.autoUploadEnabled() ? 'off' : 'auto');
        } else if (button.classList.contains('tizenSettingsSend')) {
            sendLog(button);
        } else if (button.classList.contains('tizenSettingsClose')) {
            close();
            return;
        }

        render();
    }

    T.settingsDialog = {
        open: function () {
            if (dialog) {
                return;
            }

            T.addStyle('tizenSettingsStyle', CSS);

            previousFocus = document.activeElement;

            dialog = document.createElement('div');
            dialog.className = 'tizenSettings';
            dialog.innerHTML = '<div class="tizenSettingsDialog focuscontainer">'
                + '<h2>' + T.escapeHtml(T.t('settingsTitle')) + '</h2>'
                + '<button type="button" class="tizenSettingsItem tizenSettingsPlayer"></button>'
                + '<button type="button" class="tizenSettingsItem tizenSettingsLog"></button>'
                + '<button type="button" class="tizenSettingsItem tizenSettingsSend">' + T.escapeHtml(T.t('settingsSendLog')) + '</button>'
                + '<button type="button" class="tizenSettingsItem tizenSettingsClose">' + T.escapeHtml(T.t('settingsClose')) + '</button>'
                + '<div class="tizenSettingsStatus"></div>'
                + '<div class="tizenSettingsInfo"></div>'
                + '</div>';

            dialog.addEventListener('click', onClick);
            window.addEventListener('keydown', onKeyDown, true);
            document.body.appendChild(dialog);

            render();
            dialog.querySelector('button').focus();
        },

        close: close,

        isOpen: function () {
            return !!dialog;
        }
    };
})(window.JellyfinTizen);
