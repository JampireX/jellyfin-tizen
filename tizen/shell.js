/*
 * window.NativeShell: the interface Jellyfin Web uses to talk to the app. Loaded last.
 */
(function (T) {
    'use strict';

    // Features reported to Jellyfin Web
    // NOTE: 'targetblank' is not supported: external URLs are opened in the browser by `openUrl`.
    var SupportedFeatures = [
        'clientsettings',
        'exit',
        'exitmenu',
        'htmlaudioautoplay',
        'htmlvideoautoplay',
        'physicalvolumecontrol',
        'displaylanguage',
        'screensaver',
        'multiserver',
        'subtitleappearancesettings',
        'subtitleburnsettings'
    ];

    var PLAYER_PLUGIN = 'TizenAvplayPlayer';

    var lastMediaSession = null;

    function postMessage() {
        console.log.apply(console, arguments);
    }

    // Frequent calls (the app info is asked for every request, supports() many times per page) are logged once per
    // distinct answer, so that they don't push the useful lines out of the log
    var logged = {};

    function postOnce(name, value) {
        var key = name + '\n' + value;

        if (!logged[key]) {
            logged[key] = true;
            console.log(name + ': ' + value);
        }
    }

    // Plugin definition for Jellyfin Web's pluginManager: an async function returning the class
    window[PLAYER_PLUGIN] = function () {
        return Promise.resolve(T.AvplayPlayer);
    };

    window.NativeShell = {
        AppHost: {
            init: function () {
                postMessage('AppHost.init', T.appInfo);
                return T.device.loadScreen().then(function () {
                    return T.appInfo;
                });
            },

            appName: function () {
                postOnce('AppHost.appName', T.appInfo.appName);
                return T.appInfo.appName;
            },

            appVersion: function () {
                postOnce('AppHost.appVersion', T.appInfo.appVersion);
                return T.appInfo.appVersion;
            },

            deviceId: function () {
                postOnce('AppHost.deviceId', T.appInfo.deviceId);
                return T.appInfo.deviceId;
            },

            deviceName: function () {
                postOnce('AppHost.deviceName', T.appInfo.deviceName);
                return T.appInfo.deviceName;
            },

            exit: function () {
                postMessage('AppHost.exit');
                T.tryCall('exit', function () {
                    tizen.application.getCurrentApplication().exit();
                });
            },

            getDefaultLayout: function () {
                postOnce('AppHost.getDefaultLayout', 'tv');
                return 'tv';
            },

            // Called by Jellyfin Web for its HTML5 players, and through them for AVPlay (see avplay.js)
            getDeviceProfile: function (profileBuilder) {
                var target = T.profile.target || 'html';
                postMessage('AppHost.getDeviceProfile', target);
                return T.profile.adjust(profileBuilder(T.profile.options(target)), target);
            },

            screen: function () {
                var screen = T.device.screen();
                return screen ? { width: screen.width, height: screen.height } : null;
            },

            supports: function (command) {
                var isSupported = !!command && SupportedFeatures.indexOf(String(command).toLowerCase()) != -1;
                postOnce('AppHost.supports(' + command + ')', isSupported);
                return isSupported;
            }
        },

        findServers: function (timeoutMs) {
            postMessage('findServers', timeoutMs);
            return T.discovery.findNew(timeoutMs);
        },

        openClientSettings: function () {
            postMessage('openClientSettings');
            T.settingsDialog.open();
        },

        downloadFile: function (url) {
            postMessage('downloadFile', url);
        },

        enableFullscreen: function () {
            postMessage('enableFullscreen');
        },

        disableFullscreen: function () {
            postMessage('disableFullscreen');
        },

        getPlugins: function () {
            postMessage('getPlugins');
            return [PLAYER_PLUGIN];
        },

        openUrl: function (url, target) {
            postMessage('openUrl', url, target);

            // Open in the system browser
            T.tryCall('openUrl', function () {
                var appControl = new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/view', url);
                tizen.application.launchAppControl(appControl, null, null, function (err) {
                    console.warn('[Tizen] openUrl failed', err);
                });
            });
        },

        // Called on every change of the player state: logged when the item or the action changes
        updateMediaSession: function (mediaInfo) {
            var info = mediaInfo || {};
            var key = info.itemId + ' ' + info.action + ' ' + !!info.isPaused;

            if (key !== lastMediaSession) {
                lastMediaSession = key;
                postMessage('updateMediaSession', info.action, info.itemId, info.title, info.isPaused ? 'paused' : '');
            }
        },

        hideMediaSession: function () {
            lastMediaSession = null;
            postMessage('hideMediaSession');
        }
    };
})(window.JellyfinTizen);
