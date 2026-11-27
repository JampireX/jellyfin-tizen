/*
 * Screensavers.
 *   - The system screensaver (Auto Protection) is disabled during playback: HTML5 media and AVPlay.
 *   - OLED TVs: the Jellyfin logo screensaver is turned on for users who haven't chosen a screensaver, so that a static
 *     menu doesn't stay on the screen.
 */
(function (T) {
    'use strict';

    var OLED_SCREENSAVER = 'logoscreensaver';

    var playing = [];
    var isScreenSaverEnabled = true;

    function setScreenSaverEnabled(enabled) {
        if (enabled === isScreenSaverEnabled || !T.hasWebApi('appcommon')) {
            return;
        }

        var appcommon = webapis.appcommon;

        T.tryCall('appcommon.setScreenSaver', function () {
            var State = appcommon.AppCommonScreenSaverState;
            appcommon.setScreenSaver(enabled ? State.SCREEN_SAVER_ON : State.SCREEN_SAVER_OFF, null, function (err) {
                console.warn('[Tizen] appcommon.setScreenSaver failed', err);
            });
            isScreenSaverEnabled = enabled;
        });
    }

    // Mark a source (a media element or 'avplay') as playing or not
    function setPlaying(source, isPlaying) {
        var index = playing.indexOf(source);

        if (isPlaying && index === -1) {
            playing.push(source);
        } else if (!isPlaying && index !== -1) {
            playing.splice(index, 1);
        }

        setScreenSaverEnabled(playing.length === 0);
    }

    T.playback = {
        setPlaying: setPlaying,

        // Playing HTML5 media elements
        playingMedia: function () {
            return playing.filter(function (source) {
                return typeof source === 'object';
            });
        },

        isPlaying: function () {
            return playing.length > 0;
        }
    };

    function onMediaStateChange(e) {
        var media = e.target;

        if (media instanceof HTMLMediaElement) {
            setPlaying(media, !media.paused && !media.ended);
        }
    }

    // Media events don't bubble, so listen to them in the capture phase
    ['playing', 'pause', 'ended', 'emptied', 'abort', 'error'].forEach(function (type) {
        document.addEventListener(type, onMediaStateChange, true);
    });

    T.on('avplay:state', function (state) {
        setPlaying('avplay', state === 'playing');
    });

    // OLED: default screensaver of Jellyfin Web (stored per user as "<userId>-screensaver")
    function applyOledScreensaver() {
        var api = window.ApiClient;
        var userId = api && typeof api.getCurrentUserId === 'function' ? api.getCurrentUserId() : null;

        if (!userId || !T.device.isOled()) {
            return;
        }

        var marker = 'oledScreensaver-' + userId;

        T.tryCall('OLED screensaver', function () {
            if (T.settings.get(marker) || localStorage.getItem(userId + '-screensaver') !== null) {
                return;
            }

            localStorage.setItem(userId + '-screensaver', OLED_SCREENSAVER);
            T.settings.set(marker, '1');
            console.log('[Tizen] OLED panel: screensaver ' + OLED_SCREENSAVER + ' turned on');
        });
    }

    window.addEventListener('viewshow', applyOledScreensaver);
})(window.JellyfinTizen);
