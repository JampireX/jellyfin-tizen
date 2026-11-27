/*
 * Screensavers.
 *   - The system screensaver (Auto Protection) is disabled during playback: HTML5 media and AVPlay.
 *   - OLED TVs: the Jellyfin logo screensaver is turned on for users who haven't chosen a screensaver, so that a static
 *     menu doesn't stay on the screen.
 */
(function (T) {
    'use strict';

    var OLED_SCREENSAVER = 'logoscreensaver';

    // Events after which a media element may have stopped
    var STOP_EVENTS = ['pause', 'ended', 'emptied', 'abort', 'error'];

    var playing = [];
    var isScreenSaverEnabled = true;
    var checkTimer = null;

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

    function isMedia(source) {
        return typeof source === 'object';
    }

    function isMediaPlaying(media) {
        return !media.paused && !media.ended && !media.error && document.documentElement.contains(media);
    }

    // Jellyfin Web stops a video with pause(), resets the source and removes the element at once: the pause, abort and
    // emptied events come later, from an element outside the document, so they are listened to on the element itself
    function onMediaStop(e) {
        setPlaying(e.target, isMediaPlaying(e.target));
    }

    function watch(media, enable) {
        STOP_EVENTS.forEach(function (type) {
            if (enable) {
                media.addEventListener(type, onMediaStop);
            } else {
                media.removeEventListener(type, onMediaStop);
            }
        });
    }

    // Drop media elements that stopped or left the document without an event
    function check() {
        playing.filter(isMedia).forEach(function (media) {
            if (!isMediaPlaying(media)) {
                setPlaying(media, false);
            }
        });
    }

    function scheduleCheck() {
        var hasMedia = playing.some(isMedia);

        if (hasMedia && !checkTimer) {
            checkTimer = setInterval(check, T.playback.checkInterval);
        } else if (!hasMedia && checkTimer) {
            clearInterval(checkTimer);
            checkTimer = null;
        }
    }

    // Mark a source (a media element or 'avplay') as playing or not
    function setPlaying(source, isPlaying) {
        var index = playing.indexOf(source);

        if (isPlaying && index === -1) {
            playing.push(source);
            if (isMedia(source)) {
                watch(source, true);
            }
        } else if (!isPlaying && index !== -1) {
            playing.splice(index, 1);
            if (isMedia(source)) {
                watch(source, false);
            }
        }

        scheduleCheck();
        setScreenSaverEnabled(playing.length === 0);
    }

    T.playback = {
        setPlaying: setPlaying,

        // Playing HTML5 media elements
        playingMedia: function () {
            return playing.filter(isMedia);
        },

        isPlaying: function () {
            return playing.length > 0;
        },

        check: check,

        // How often playing media elements are checked (ms)
        checkInterval: 10000
    };

    // Media events don't bubble: the start of the playback is seen in the capture phase (the element is in the document)
    document.addEventListener('playing', function (e) {
        var media = e.target;

        if (media instanceof HTMLMediaElement) {
            setPlaying(media, isMediaPlaying(media));
        }
    }, true);

    T.on('avplay:state', function (state) {
        setPlaying('avplay', state === 'playing');
    });

    T.on('webready', function (web) {
        if (web.events && web.playbackManager) {
            web.events.on(web.playbackManager, 'playbackstop', check);
        }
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
