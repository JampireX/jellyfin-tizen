/*
 * Changes to the UI of Jellyfin Web:
 *   - UI scale: with the fullscreen base screen resolution (ultra-wide screen support), some TVs (e.g. 8K) render the
 *     app in a resolution higher than 1080p, making the UI too small. The fonts are scaled to compensate. The size
 *     is fixed for the window without the on-screen keyboard: Jellyfin Web sizes the fonts by the window height,
 *     and the keyboard makes the window lower, which shrank the whole page while typing.
 *   - "Add server" page: the servers found on the network are offered.
 *   - Quick Connect: the code is shown on the login page instead of in a dialog.
 */
(function (T) {
    'use strict';

    // Root font size of Jellyfin Web on TVs (px): TVs get src/styles/fonts.sized.scss (see loadFonts in
    // src/index.jsx), 27px for window heights from 1000px, 20px from 720px
    var TV_FONT_SIZE = 27;
    var TV_FONT_SIZE_720 = 20;

    T.addTexts('en', {
        found: 'Found on your network',
        searching: 'Searching for servers on your network…',
        none: 'No servers found on your network. Enter the address below.',
        quickConnect: 'Quick Connect',
        quickConnectHint: 'Enter this code in Jellyfin on a phone or computer: user menu → Quick Connect. The TV then signs in by itself.'
    });
    T.addTexts('ru', {
        found: 'Найдены в локальной сети',
        searching: 'Поиск серверов в локальной сети…',
        none: 'В локальной сети серверы не найдены. Введите адрес ниже.',
        quickConnect: 'Быстрое подключение',
        quickConnectHint: 'Введите этот код в Jellyfin на телефоне или компьютере: меню пользователя → Быстрое подключение. Вход на ТВ выполнится сам.'
    });

    var fullWindow = null;

    // Size of the window without the on-screen keyboard, which makes the window lower, not narrower
    function fullWindowSize() {
        var width = window.innerWidth;
        var height = window.innerHeight;

        if (!fullWindow || width !== fullWindow.width || height >= fullWindow.height) {
            fullWindow = { width: width, height: height };
        }

        return fullWindow;
    }

    // The root font size Jellyfin Web would use for the full window (scaled above 1080p), set explicitly
    function updateUiScale() {
        var size = fullWindowSize();
        var scale = Math.min(size.width, size.height) / T.BASE_HEIGHT;
        var fontSize = 0;
        var css = '';
        var style = document.getElementById('tizenUiScale');

        if (size.height >= 1000) {
            fontSize = TV_FONT_SIZE * Math.max(1, scale);
        } else if (size.height >= 720) {
            fontSize = TV_FONT_SIZE_720;
        }

        if (fontSize) {
            css = 'html.layout-tv{font-size:' + fontSize.toFixed(2) + 'px}';
        }

        if (!style) {
            if (!css) {
                return;
            }

            style = document.createElement('style');
            style.id = 'tizenUiScale';
            document.head.appendChild(style);
        }

        if (style.textContent !== css) {
            console.log('[Tizen] UI font size: ' + (fontSize ? fontSize.toFixed(2) + 'px' : 'default'));
            style.textContent = css;
        }
    }

    updateUiScale();
    window.addEventListener('resize', updateUiScale);

    function showFoundServers(view) {
        var form = view && view.querySelector && view.querySelector('.addServerForm');

        if (!form) {
            return;
        }

        var box = form.querySelector('.tizenFoundServers');

        if (!box) {
            box = document.createElement('div');
            box.className = 'tizenFoundServers';
            form.insertBefore(box, form.querySelector('.inputContainer'));

            box.addEventListener('click', function (e) {
                var button = e.target.closest ? e.target.closest('.tizenFoundServer') : null;
                var input = form.querySelector('#txtServerHost');
                var submit = form.querySelector('.button-submit');

                if (button && input && submit) {
                    input.value = button.getAttribute('data-address');
                    submit.click();
                }
            });
        }

        function serverButton(server) {
            return '<button is="emby-button" type="button" class="raised block button-alt tizenFoundServer" data-address="'
                + T.escapeHtml(server.Address) + '"><span>' + T.escapeHtml(server.Name) + ' — '
                + T.escapeHtml(server.Address.replace(/^https?:\/\//, '')) + '</span></button>';
        }

        // Re-rendered only when something changed; new servers are added below the shown ones, so that the focus
        // stays on the button the user is on
        function render(scan) {
            if (!document.body.contains(box)) {
                return false;
            }

            var html;

            if (scan.servers.length) {
                html = '<h3>' + T.escapeHtml(T.t('found')) + '</h3>' + scan.servers.map(serverButton).join('');
            } else {
                html = '<div class="fieldDescription">' + T.escapeHtml(T.t(scan.finished ? 'none' : 'searching')) + '</div>';
            }

            html += '<br />';

            if (box.tizenHtml === html) {
                return true;
            }

            var shown = box.querySelectorAll('.tizenFoundServer');
            var isPrefix = shown.length > 0 && shown.length < scan.servers.length;

            for (var i = 0; isPrefix && i < shown.length; i++) {
                isPrefix = shown[i].getAttribute('data-address') === scan.servers[i].Address;
            }

            if (isPrefix) {
                var end = box.lastChild;
                scan.servers.slice(shown.length).forEach(function (server) {
                    end.insertAdjacentHTML('beforebegin', serverButton(server));
                });
            } else {
                var focused = document.activeElement;
                var address = focused && box.contains(focused) && focused.closest
                    ? (focused.closest('.tizenFoundServer') || focused).getAttribute('data-address')
                    : null;

                box.innerHTML = html;

                if (address) {
                    var buttons = box.querySelectorAll('.tizenFoundServer');
                    for (var j = 0; j < buttons.length; j++) {
                        if (buttons[j].getAttribute('data-address') === address) {
                            buttons[j].focus();
                        }
                    }
                }
            }

            box.tizenHtml = html;
            return true;
        }

        var scan = T.discovery.get();

        if (render(scan) && !scan.finished) {
            scan.listeners.push(function update(current) {
                if (!render(current)) {
                    current.listeners.splice(current.listeners.indexOf(update), 1);
                }
            });
        }
    }

    // Quick Connect: Jellyfin Web shows the code in a dialog (#quickConnectAlert, see authenticateQuickConnect in
    // apps/legacy/controllers/session/login) and keeps asking the server until the code is authorized. The dialog is
    // closed at once (its polling goes on) and the code is shown below the Quick Connect button of the login page.

    var QUICK_CONNECT_CSS = [
        '.tizenQuickConnectCode{margin:1em 0;padding:.8em 1em;border-radius:.3em;background:rgba(255,255,255,.08);text-align:center}',
        '.tizenQuickConnectTitle{font-size:1.1em}',
        '.tizenQuickConnectDigits{font-size:3em;font-weight:600;letter-spacing:.15em;margin:.15em 0}'
    ].join('');

    function webText(key, fallback) {
        var globalize = T.web && T.web.globalize;
        var text = globalize ? T.tryCall('globalize', function () {
            return globalize.translate(key);
        }) : null;
        return text && text !== key ? text : fallback;
    }

    // The Quick Connect button of the shown login page
    function quickConnectButton() {
        var buttons = document.querySelectorAll('.btnQuick');

        for (var i = 0; i < buttons.length; i++) {
            var page = buttons[i].closest ? buttons[i].closest('.page') : null;
            if (!buttons[i].classList.contains('hide') && (!page || !page.classList.contains('hide'))) {
                return buttons[i];
            }
        }

        return null;
    }

    // The server forgets a code after 10 minutes
    var QUICK_CONNECT_CODE_LIFETIME = 10 * 60 * 1000;

    // Jellyfin Web asks the server for the state of a code every 5 s until it is authorized or refused. Its dialog is
    // modal; without it the login page can be left (another server chosen) and the timer went on for 10 minutes -
    // a code authorized later would have signed the TV in to the server that was left. The timer isn't reachable
    // from outside, so the timers started around the dialog are remembered and stopped with the shown code.
    var QUICK_CONNECT_POLL_INTERVAL = 5000;
    var QUICK_CONNECT_POLL_WINDOW = 3000;
    var recentTimers = [];
    var nativeSetInterval = window.setInterval;

    window.setInterval = function (handler, delay) {
        var id = nativeSetInterval.apply(window, arguments);

        if (Number(delay) === QUICK_CONNECT_POLL_INTERVAL) {
            recentTimers.push({ id: id, at: T.now() });
            if (recentTimers.length > 20) {
                recentTimers.shift();
            }
        }

        return id;
    };

    function stopQuickConnectPolling(box) {
        (box.tizenTimers || []).forEach(function (id) {
            clearInterval(id);
        });
        box.tizenTimers = [];
    }

    // Remove the shown codes, except a recent one in the view `keep` (closing the dialog goes back in the history,
    // which shows the login page again)
    function removeQuickConnectCodes(keep) {
        var boxes = document.querySelectorAll('.tizenQuickConnectCode');
        for (var i = 0; i < boxes.length; i++) {
            if (!keep || !keep.contains(boxes[i]) || T.now() - boxes[i].tizenShownAt > QUICK_CONNECT_CODE_LIFETIME) {
                stopQuickConnectPolling(boxes[i]);
                boxes[i].parentNode.removeChild(boxes[i]);
            }
        }
    }

    function showQuickConnectCode(button, code) {
        T.addStyle('tizenQuickConnectStyle', QUICK_CONNECT_CSS);
        removeQuickConnectCodes();

        var box = document.createElement('div');
        box.className = 'tizenQuickConnectCode';
        box.innerHTML = '<div class="tizenQuickConnectTitle"></div><div class="tizenQuickConnectDigits"></div>'
            + '<div class="fieldDescription"></div>';
        box.querySelector('.tizenQuickConnectTitle').textContent = webText('QuickConnect', T.t('quickConnect'));
        box.querySelector('.tizenQuickConnectDigits').textContent = code;
        box.querySelector('.fieldDescription').textContent = T.t('quickConnectHint');
        box.tizenShownAt = T.now();
        box.tizenTimers = recentTimers.filter(function (timer) {
            return box.tizenShownAt - timer.at <= QUICK_CONNECT_POLL_WINDOW;
        }).map(function (timer) {
            return timer.id;
        });
        recentTimers = [];
        button.parentNode.insertBefore(box, button.nextSibling);
        console.log('[Tizen] Quick Connect code on the login page');
    }

    function handleQuickConnectDialog(container) {
        var dialog = container.querySelector && container.querySelector('#quickConnectAlert');
        var text = dialog && dialog.querySelector('.text');
        var match = text ? /\d{4,}/.exec(text.textContent.replace(/\s+/g, '')) : null;
        var button = quickConnectButton();
        var ok = dialog && dialog.querySelector('.btnOption');

        // Anything unexpected: Jellyfin's dialog stays
        if (!match || !button || !ok || dialog.tizenHandled) {
            return;
        }

        dialog.tizenHandled = true;
        // Not shown at all (the dialog is opened synchronously on TVs: no animation)
        container.style.visibility = 'hidden';
        if (dialog.backdrop) {
            dialog.backdrop.style.visibility = 'hidden';
        }

        showQuickConnectCode(button, match[0]);

        function close() {
            if (dialog.backdrop) {
                dialog.backdrop.style.visibility = 'hidden';
            }
            // Like "Got it": closes the dialog the proper way (focus scope, history), the polling goes on
            ok.click();
        }

        if (dialog.classList.contains('opened')) {
            close();
        } else {
            dialog.addEventListener('open', close);
        }
    }

    if (window.MutationObserver) {
        new MutationObserver(function (mutations) {
            mutations.forEach(function (mutation) {
                for (var i = 0; i < mutation.addedNodes.length; i++) {
                    var node = mutation.addedNodes[i];
                    if (node.nodeType === 1 && node.classList.contains('dialogContainer')) {
                        T.tryCall('quick connect dialog', function () {
                            handleQuickConnectDialog(node);
                        });
                    }
                }
            });
        }).observe(document.body || document.documentElement, { childList: true });
    }

    window.addEventListener('viewshow', function (e) {
        // The code of an earlier visit of the login page is gone
        removeQuickConnectCodes(e.target);
        showFoundServers(e.target);
    });
})(window.JellyfinTizen);
