/*
 * Changes to the UI of Jellyfin Web:
 *   - UI scale: with the fullscreen base screen resolution (ultra-wide screen support), some TVs (e.g. 8K) render the
 *     app in a resolution higher than 1080p, making the UI too small. The fonts are scaled to compensate.
 *   - "Add server" page: the servers found on the network are offered.
 */
(function (T) {
    'use strict';

    // Root font size of Jellyfin Web on TVs at 1080p (px): TVs get src/styles/fonts.sized.scss (see loadFonts in
    // src/index.jsx), 27px for window heights from 1000px, which every scaled window has
    var TV_FONT_SIZE = 27;

    T.addTexts('en', {
        found: 'Found on your network',
        searching: 'Searching for servers on your network…',
        none: 'No servers found on your network. Enter the address below.'
    });
    T.addTexts('ru', {
        found: 'Найдены в локальной сети',
        searching: 'Поиск серверов в локальной сети…',
        none: 'В локальной сети серверы не найдены. Введите адрес ниже.'
    });

    function updateUiScale() {
        var scale = Math.min(window.innerWidth, window.innerHeight) / T.BASE_HEIGHT;
        var css = '';
        var style = document.getElementById('tizenUiScale');

        if (scale > 1.05) {
            css = 'html.layout-tv{font-size:' + (TV_FONT_SIZE * scale).toFixed(2) + 'px}';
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
            console.log('[Tizen] UI scale: ' + scale.toFixed(2));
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

    window.addEventListener('viewshow', function (e) {
        showFoundServers(e.target);
    });
})(window.JellyfinTizen);
