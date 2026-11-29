/*
 * Remote control keys.
 *
 * Media keys are registered for the whole app. During video playback (on the player page):
 *   red - next subtitle track, green - next audio track, yellow - playback info, blue - aspect ratio,
 *   0-9 - jump to 0-90 %, Channel up/down - next/previous item (episode).
 */
(function (T) {
    'use strict';

    // Media keys to be handled by the app
    var MEDIA_KEYS = [
        'MediaPlay',
        'MediaPause',
        'MediaStop',
        'MediaTrackPrevious',
        'MediaTrackNext',
        'MediaRewind',
        'MediaFastForward'
    ];

    var EXTRA_KEYS = ['ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', 'ChannelUp', 'ChannelDown',
        '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

    // Toggles playback. It is registered on playback pages only, so that the system on-screen playback control
    // (which sends the separate media keys) is available on other pages.
    var PLAY_PAUSE_KEY = 'MediaPlayPause';

    // Key codes
    var MEDIA_PAUSE = 19;
    var RED = 403;
    var GREEN = 404;
    var YELLOW = 405;
    var BLUE = 406;
    var CHANNEL_UP = 427;
    var CHANNEL_DOWN = 428;

    // Commands of Jellyfin Web's inputManager for the color keys
    var COLOR_COMMANDS = {};
    COLOR_COMMANDS[RED] = 'changesubtitletrack';
    COLOR_COMMANDS[GREEN] = 'changeaudiotrack';
    COLOR_COMMANDS[YELLOW] = 'togglestats';
    COLOR_COMMANDS[BLUE] = 'changezoom';

    var supportedKeys;

    function isKeySupported(keyName) {
        if (supportedKeys === undefined) {
            supportedKeys = T.tryCall('tvinputdevice.getSupportedKeys', function () {
                return tizen.tvinputdevice.getSupportedKeys().map(function (key) {
                    return key.name;
                });
            }, null);
        }

        // Assume supported, if the list is not available
        return !supportedKeys || supportedKeys.indexOf(keyName) !== -1;
    }

    function registerKey(keyName) {
        return T.tryCall('tvinputdevice.registerKey(' + keyName + ')', function () {
            tizen.tvinputdevice.registerKey(keyName);
            return true;
        }, false);
    }

    function registerKeys(keyNames) {
        var keys = keyNames.filter(isKeySupported);

        if (!keys.length) {
            return;
        }

        function registerOneByOne() {
            keys.forEach(registerKey);
        }

        if (typeof tizen.tvinputdevice.registerKeyBatch !== 'function') {
            registerOneByOne();
            return;
        }

        try {
            tizen.tvinputdevice.registerKeyBatch(keys, null, function (err) {
                console.warn('[Tizen] tvinputdevice.registerKeyBatch failed', err);
                registerOneByOne();
            });
        } catch (err) {
            console.warn('[Tizen] tvinputdevice.registerKeyBatch failed', err);
            registerOneByOne();
        }
    }

    var isPlayPauseRegistered = false;

    function setPlayPauseKeyRegistered(register) {
        if (register === isPlayPauseRegistered || !isKeySupported(PLAY_PAUSE_KEY)) {
            return;
        }

        if (register) {
            isPlayPauseRegistered = registerKey(PLAY_PAUSE_KEY);
        } else {
            T.tryCall('tvinputdevice.unregisterKey(' + PLAY_PAUSE_KEY + ')', function () {
                tizen.tvinputdevice.unregisterKey(PLAY_PAUSE_KEY);
            });
            isPlayPauseRegistered = false;
        }
    }

    function isPlaybackPage() {
        return location.hash.indexOf('/queue') !== -1 || location.hash.indexOf('/video') !== -1;
    }

    function updateKeys() {
        // Disable on-screen playback control, if available on the page
        setPlayPauseKeyRegistered(isPlaybackPage());
    }

    window.addEventListener('load', function () {
        registerKeys(MEDIA_KEYS.concat(EXTRA_KEYS));
        updateKeys();
    });

    window.addEventListener('viewshow', updateKeys);

    // jellyfin-web doesn't recognize the 'MediaPause' key of Tizen. It's given to the inputManager as the 'pause'
    // command. Before the Jellyfin Web modules are known, it's forwarded as a 'Pause' key, which works on Chromium 48+
    // only (no KeyboardEvent.code in older versions).
    function forwardMediaPause(e) {
        var web = T.web;

        if (web && web.inputManager && typeof web.inputManager.handleCommand === 'function') {
            T.tryCall('pause command', function () {
                web.inputManager.handleCommand('pause');
            });
            return true;
        }

        var pauseEvent = T.tryCall('KeyboardEvent', function () {
            return new KeyboardEvent('keydown', {
                key: 'Pause',
                code: 'Pause',
                bubbles: true,
                cancelable: true
            });
        });

        if (!pauseEvent) {
            return false;
        }

        (e.target || document.body).dispatchEvent(pauseEvent);
        return true;
    }

    // The video player page (not a theme video playing on a details page)
    function isVideoPage() {
        return /^#!?\/video(?:[?/]|$)/.test(location.hash);
    }

    function isPlayingVideo() {
        var web = T.web;
        return isVideoPage() && !!(web && web.playbackManager && T.tryCall('isPlayingVideo', function () {
            return web.playbackManager.isPlayingVideo();
        }, false));
    }

    function isTyping() {
        var element = document.activeElement;
        return !!element && (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA');
    }

    // Action for a key during video playback, or null
    function videoKeyAction(keyCode) {
        var web = T.web;
        var command = COLOR_COMMANDS[keyCode];

        if (command) {
            return function () {
                web.inputManager.handleCommand(command);
            };
        }

        if (keyCode === CHANNEL_UP || keyCode === CHANNEL_DOWN) {
            return function () {
                web.inputManager.handleCommand(keyCode === CHANNEL_UP ? 'channelup' : 'channeldown');
            };
        }

        if (keyCode >= 48 && keyCode <= 57) {
            return function () {
                web.playbackManager.seekPercent((keyCode - 48) * 10);
            };
        }

        return null;
    }

    window.addEventListener('keydown', function (e) {
        var handled = false;

        if (e.keyCode === MEDIA_PAUSE && e.code !== 'Pause') {
            handled = forwardMediaPause(e);
        } else if (T.web && T.web.inputManager && isPlayingVideo() && !isTyping()) {
            var action = videoKeyAction(e.keyCode);

            if (action) {
                T.tryCall('key ' + e.keyCode, action);
                handled = true;
            }
        }

        if (handled) {
            e.preventDefault();
            e.stopImmediatePropagation();
        }
    }, true);

    // Jellyfin Web fills the playback info (stats) overlay on the player's 'timeupdate' only: opened while the video
    // is paused or buffering - as it is after reaching the menu with the remote - it stays empty and looks broken.
    // While the overlay is shown and the player sends no time updates, they are sent for it (once a second).
    var STATS_REFRESH_INTERVAL = 1000;
    // Kept: timers and observers may still fire while the page is being closed
    var page = document;

    function currentPlayer() {
        var manager = T.web && T.web.playbackManager;

        if (!manager) {
            return null;
        }

        return T.tryCall('getCurrentPlayer', function () {
            return typeof manager.getCurrentPlayer === 'function' ? manager.getCurrentPlayer() : manager._currentPlayer;
        }, null) || null;
    }

    T.refreshStats = function () {
        var overlay = page.querySelector('.playerStats:not(.hide)');
        var events = T.web && T.web.events;

        if (!overlay || !events || typeof events.trigger !== 'function' || !isVideoPage()) {
            return false;
        }

        var player = currentPlayer();

        if (!player) {
            return false;
        }

        var content = overlay.querySelector('.playerStats-stats');
        var isEmpty = !content || !content.innerHTML;
        var isPaused = T.tryCall('player.paused', function () {
            return typeof player.paused === 'function' && !!player.paused();
        }, false);

        if (!isEmpty && !isPaused) {
            return false;
        }

        T.tryCall('stats timeupdate', function () {
            events.trigger(player, 'timeupdate');
        });

        return true;
    };

    // The timer runs only while the overlay exists (Jellyfin Web removes it when the player page is left)
    var statsTimer = null;

    // The overlay of Jellyfin Web is one narrow column that runs off a TV screen once the rows of the fork are
    // added: two columns, a category is not split between them where the browser can avoid it
    var STATS_CSS = [
        '.playerStats-tv{max-width:94%}',
        '.playerStats-tv .playerStats-stats{display:block;max-width:none;-webkit-column-count:2;column-count:2;-webkit-column-gap:2em;column-gap:2em}',
        '.playerStats-tv .playerStats-stat{-webkit-column-break-inside:avoid;break-inside:avoid}',
        '.playerStats-tv .playerStats-stat-header{-webkit-column-break-after:avoid;break-after:avoid}'
    ].join('');

    function watchStats() {
        if (page.querySelector('.playerStats')) {
            T.addStyle('tizenStatsStyle', STATS_CSS);
        }

        if (statsTimer !== null || !page.querySelector('.playerStats')) {
            return;
        }

        statsTimer = setInterval(function () {
            if (!page.querySelector('.playerStats')) {
                clearInterval(statsTimer);
                statsTimer = null;
                return;
            }

            T.refreshStats();
        }, STATS_REFRESH_INTERVAL);
    }

    // The overlay is appended to the body
    function observeStats() {
        if (!page.body || typeof MutationObserver !== 'function') {
            return;
        }

        new MutationObserver(watchStats).observe(page.body, { childList: true });
        watchStats();
    }

    if (page.body) {
        observeStats();
    } else {
        page.addEventListener('DOMContentLoaded', observeStats);
    }
})(window.JellyfinTizen);
