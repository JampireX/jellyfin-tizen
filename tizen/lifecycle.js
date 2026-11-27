/*
 * App lifecycle (multitasking).
 *   - Hidden (Home, another app, TV off): the playback is paused, like the Return key does (JavaScript is paused too).
 *   - Back after REFRESH_AFTER: the data on the page is refreshed in place (the page and the focus stay).
 *   - Back after RELOAD_AFTER (e.g. overnight): the app is reloaded.
 * Nothing is refreshed while something is played.
 */
(function (T) {
    'use strict';

    var REFRESH_AFTER = 15 * 60 * 1000;
    var RELOAD_AFTER = 6 * 60 * 60 * 1000;

    var hiddenSince = null;

    function hasActivePlayback() {
        if (location.hash.indexOf('/video') !== -1) {
            return true;
        }

        if (T.avplay && T.avplay.isActive()) {
            return true;
        }

        var media = document.querySelectorAll('video, audio');

        for (var i = 0; i < media.length; i++) {
            // jellyfin-web removes the 'src' attribute when the playback stops
            if (media[i].getAttribute('src') && !media[i].ended && !media[i].error) {
                return true;
            }
        }

        return false;
    }

    // Refresh the data of the current page without reloading the app
    function refresh() {
        // React pages: invalidate the cached items (Jellyfin Web's EventType.REFRESH_NEEDED)
        if (window.Events && typeof window.Events.trigger === 'function') {
            T.tryCall('REFRESH_NEEDED', function () {
                window.Events.trigger(document, 'REFRESH_NEEDED');
            });
        }

        // Legacy pages (home sections, libraries): reload the visible item lists
        var containers = document.querySelectorAll('.itemsContainer');
        var count = 0;

        for (var i = 0; i < containers.length; i++) {
            var container = containers[i];

            if (typeof container.refreshItems === 'function' && container.offsetParent !== null) {
                T.tryCall('refreshItems', function () {
                    container.refreshItems();
                });
                count++;
            }
        }

        console.log('[Tizen] Refreshed ' + count + ' lists');
    }

    T.lifecycle = {
        refresh: refresh
    };

    document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
            hiddenSince = T.now();

            T.playback.playingMedia().forEach(function (media) {
                T.tryCall('pause', function () {
                    media.pause();
                });
            });

            T.emit('apphidden');
        } else if (hiddenSince !== null) {
            var hiddenTime = T.now() - hiddenSince;
            hiddenSince = null;

            T.emit('appvisible', hiddenTime);

            if (hasActivePlayback()) {
                return;
            }

            if (hiddenTime >= RELOAD_AFTER) {
                console.log('[Tizen] App was hidden for ' + Math.round(hiddenTime / 1000) + 's: reloading');
                T.reloadPage();
            } else if (hiddenTime >= REFRESH_AFTER) {
                console.log('[Tizen] App was hidden for ' + Math.round(hiddenTime / 1000) + 's: refreshing');
                refresh();
            }
        }
    });
})(window.JellyfinTizen);
