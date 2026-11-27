(function () {
    'use strict';

    console.log('Tizen adapter');

    // NOTE: This file is not transpiled. Keep it ES5 to support old Tizen versions.

    // Base resolution of the web app: the UI is designed for 1920x1080
    var BASE_WIDTH = 1920;
    var BASE_HEIGHT = 1080;

    // Font size of the TV layout in jellyfin-web (src/styles/fonts.scss)
    var TV_LAYOUT_FONT_SIZE = 125;

    // Timeout for platform queries, so that a stuck API doesn't block the app startup
    var SYSTEMINFO_TIMEOUT = 2000;

    // Reload the app on return, if it was hidden longer than this (e.g. the TV was turned off),
    // so that the content is not stale
    var RELOAD_AFTER_HIDDEN = 15 * 60 * 1000;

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

    // Toggles playback. It is registered on playback pages only, so that the system on-screen playback control
    // (which sends the separate media keys) is available on other pages.
    var PLAY_PAUSE_KEY = 'MediaPlayPause';

    // Key code of 'MediaPause'
    var MEDIA_PAUSE_KEY_CODE = 19;

    function tryCall(name, fn, fallback) {
        try {
            return fn();
        } catch (err) {
            console.warn('[Tizen] ' + name + ' failed', err);
            return fallback;
        }
    }

    function hasWebApi(name) {
        return typeof webapis !== 'undefined' && !!webapis && !!webapis[name];
    }

    // Similar to jellyfin-web
    function generateDeviceId() {
        return btoa([navigator.userAgent, new Date().getTime()].join('|')).replace(/=/g, '1');
    }

    function getDeviceId() {
        // Use variable '_deviceId2' to mimic jellyfin-web

        var deviceId = localStorage.getItem('_deviceId2');

        if (!deviceId) {
            deviceId = generateDeviceId();
            localStorage.setItem('_deviceId2', deviceId);
        }

        return deviceId;
    }

    function getDeviceName() {
        var model;

        if (hasWebApi('productinfo')) {
            model = tryCall('productinfo.getRealModel', function () {
                return webapis.productinfo.getRealModel();
            }) || tryCall('productinfo.getModel', function () {
                return webapis.productinfo.getModel();
            });
        }

        return model ? 'Samsung Smart TV (' + model + ')' : 'Samsung Smart TV';
    }

    function getAppVersion() {
        return tryCall('getAppVersion', function () {
            return tizen.application.getCurrentApplication().appInfo.version;
        }, '0.0.0');
    }

    var AppInfo = {
        deviceId: getDeviceId(),
        deviceName: getDeviceName(),
        appName: 'Jellyfin for Tizen',
        appVersion: getAppVersion()
    };

    // List of supported features
    // NOTE: 'targetblank' is not supported: external URLs are opened in the browser by `openUrl`.
    var SupportedFeatures = [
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

    function getPropertyValue(property) {
        return new Promise(function (resolve) {
            var timeout = setTimeout(function () {
                console.warn('[Tizen] systeminfo ' + property + ' timed out');
                resolve(null);
            }, SYSTEMINFO_TIMEOUT);

            function done(value) {
                clearTimeout(timeout);
                resolve(value);
            }

            try {
                tizen.systeminfo.getPropertyValue(property, done, function (err) {
                    console.warn('[Tizen] systeminfo ' + property + ' failed', err);
                    done(null);
                });
            } catch (err) {
                console.warn('[Tizen] systeminfo ' + property + ' failed', err);
                done(null);
            }
        });
    }

    // Returns how many times the panel is larger than the app resolution (1080p)
    function getPanelScale() {
        if (!hasWebApi('productinfo')) {
            return 1;
        }

        var productinfo = webapis.productinfo;

        if (typeof productinfo.is8KPanelSupported === 'function' && tryCall('productinfo.is8KPanelSupported', function () {
            return productinfo.is8KPanelSupported();
        })) {
            console.log('8K UHD is supported');
            return 4;
        }

        if (typeof productinfo.isUdPanelSupported === 'function' && tryCall('productinfo.isUdPanelSupported', function () {
            return productinfo.isUdPanelSupported();
        })) {
            console.log('4K UHD is supported');
            return 2;
        }

        console.log('UHD is not supported');
        return 1;
    }

    function getDisplayResolution() {
        return getPropertyValue('DISPLAY').then(function (display) {
            var width = (display && display.resolutionWidth) || window.screen.width || BASE_WIDTH;
            var height = (display && display.resolutionHeight) || window.screen.height || BASE_HEIGHT;

            // The app runs in 1080p on UHD panels, unless the native resolution is reported
            var scale = Math.min(width, height) > BASE_HEIGHT ? 1 : getPanelScale();

            return {
                width: Math.floor(width * scale),
                height: Math.floor(height * scale)
            };
        });
    }

    var systeminfo;
    var systeminfoPromise;

    function getSystemInfo() {
        if (systeminfo) {
            return Promise.resolve(systeminfo);
        }

        if (!systeminfoPromise) {
            // PANEL is available since Tizen 5.5
            systeminfoPromise = getPropertyValue('PANEL').then(function (panel) {
                if (panel && panel.panelWidth > 0 && panel.panelHeight > 0) {
                    return {
                        width: panel.panelWidth,
                        height: panel.panelHeight
                    };
                }

                return getDisplayResolution();
            }).then(function (resolution) {
                console.log('Screen resolution: ' + resolution.width + 'x' + resolution.height);

                systeminfo = {
                    resolutionWidth: resolution.width,
                    resolutionHeight: resolution.height
                };

                return systeminfo;
            }).catch(function (err) {
                console.warn('[Tizen] getSystemInfo failed', err);
                return null;
            });
        }

        return systeminfoPromise;
    }

    var supportsHdr;

    // Returns device capabilities to override the jellyfin-web defaults
    function getProfileOptions() {
        var options = {
            enableMkvProgressive: false,
            enableSsaRender: true
        };

        if (supportsHdr === undefined) {
            supportsHdr = null;

            if (hasWebApi('avinfo') && typeof webapis.avinfo.isHdrTvSupport === 'function') {
                supportsHdr = tryCall('avinfo.isHdrTvSupport', function () {
                    return webapis.avinfo.isHdrTvSupport();
                }, null);
            }

            console.log('HDR is ' + (supportsHdr === null ? 'unknown' : (supportsHdr ? 'supported' : 'not supported')));
        }

        // jellyfin-web assumes that every Tizen TV supports HDR
        if (supportsHdr === false) {
            options.supportsHdr10 = false;
            options.supportsHlg = false;
        }

        return options;
    }

    // Server discovery: Jellyfin announces itself only over UDP (port 7359), which a web app can't use.
    // So the TV's /24 subnet is probed over HTTP on the default port. The scan starts with the app and runs in the
    // background; results are reused for a while.

    var DISCOVERY_PORT = 8096;
    var DISCOVERY_PROBE_TIMEOUT = 1500;
    var DISCOVERY_CONCURRENCY = 128; // stays below Chromium's 256 sockets per pool
    var DISCOVERY_MAX_AGE = 30 * 1000;

    function parseIPv4(text) {
        var parts = String(text || '').split('.');

        if (parts.length !== 4) {
            return null;
        }

        var value = 0;

        for (var i = 0; i < 4; i++) {
            if (!/^\d{1,3}$/.test(parts[i]) || +parts[i] > 255) {
                return null;
            }
            value = value * 256 + (+parts[i]);
        }

        return value;
    }

    function formatIPv4(value) {
        return [Math.floor(value / 16777216) % 256, Math.floor(value / 65536) % 256, Math.floor(value / 256) % 256, value % 256].join('.');
    }

    // Host addresses to probe: the subnet of the TV, at most its /24, without the TV itself
    function discoveryHosts(ip, mask) {
        var address = parseIPv4(ip);
        var netmask = parseIPv4(mask);

        if (address === null || address === 0) {
            return [];
        }

        // At most a /24: a bigger network is too large to probe
        if (netmask === null || netmask < 0xFFFFFF00) {
            netmask = 0xFFFFFF00;
        }

        var size = 0x100000000 - netmask;
        var network = address - (address % size);
        var hosts = [];

        for (var host = network + 1; host < network + size - 1; host++) {
            if (host !== address) {
                hosts.push(formatIPv4(host));
            }
        }

        return hosts;
    }

    // The IPv4 address and mask of the TV: Samsung Network API, else Tizen SystemInfo
    function getNetwork() {
        if (hasWebApi('network')) {
            var ip = tryCall('network.getIp', function () {
                return webapis.network.getIp();
            });
            var mask = tryCall('network.getSubnetMask', function () {
                return webapis.network.getSubnetMask();
            });

            if (parseIPv4(ip)) {
                return Promise.resolve({ ip: ip, mask: mask });
            }
        }

        return getPropertyValue('ETHERNET_NETWORK').then(function (ethernet) {
            if (ethernet && parseIPv4(ethernet.ipAddress)) {
                return { ip: ethernet.ipAddress, mask: ethernet.subnetMask };
            }

            return getPropertyValue('WIFI_NETWORK').then(function (wifi) {
                return wifi && parseIPv4(wifi.ipAddress) ? { ip: wifi.ipAddress, mask: wifi.subnetMask } : null;
            });
        });
    }

    // A Jellyfin server at the address, or null
    function probeServer(host) {
        return new Promise(function (resolve) {
            var address = 'http://' + host + ':' + DISCOVERY_PORT;
            var xhr = new XMLHttpRequest();

            xhr.timeout = DISCOVERY_PROBE_TIMEOUT;
            xhr.onload = function () {
                var info = null;

                try {
                    info = xhr.status === 200 ? JSON.parse(xhr.responseText) : null;
                } catch (err) {
                    info = null;
                }

                if (info && info.Id && /jellyfin/i.test(info.ProductName || '')) {
                    resolve({ Id: info.Id, Name: info.ServerName || host, Address: address, Version: info.Version });
                } else {
                    resolve(null);
                }
            };
            xhr.onerror = xhr.ontimeout = xhr.onabort = function () {
                resolve(null);
            };

            try {
                xhr.open('GET', address + '/System/Info/Public', true);
                xhr.send();
            } catch (err) {
                resolve(null);
            }
        });
    }

    var discovery = null;

    function scanNetwork() {
        var scan = {
            started: Date.now(),
            servers: [],
            listeners: []
        };

        function add(server) {
            for (var i = 0; i < scan.servers.length; i++) {
                if (scan.servers[i].Id === server.Id) {
                    return;
                }
            }

            scan.servers.push(server);
            scan.listeners.slice().forEach(function (listener) {
                tryCall('discovery listener', function () {
                    listener(scan);
                });
            });
        }

        scan.done = getNetwork().then(function (network) {
            var hosts = network ? discoveryHosts(network.ip, network.mask) : [];
            var next = 0;

            console.log('[Tizen] Searching for servers in ' + hosts.length + ' addresses' + (network ? ' near ' + network.ip : ''));

            function worker() {
                if (next >= hosts.length) {
                    return Promise.resolve();
                }

                return probeServer(hosts[next++]).then(function (server) {
                    if (server) {
                        console.log('[Tizen] Found server ' + server.Name + ' at ' + server.Address);
                        add(server);
                    }
                    return worker();
                });
            }

            var workers = [];

            for (var i = 0; i < Math.min(DISCOVERY_CONCURRENCY, hosts.length); i++) {
                workers.push(worker());
            }

            return Promise.all(workers);
        }).catch(function (err) {
            console.warn('[Tizen] Server search failed', err);
        }).then(function () {
            scan.finished = Date.now();
            scan.listeners.slice().forEach(function (listener) {
                tryCall('discovery listener', function () {
                    listener(scan);
                });
            });
            return scan.servers;
        });

        return scan;
    }

    // The current scan, or a new one if there is none or the last one is old
    function getDiscovery() {
        if (!discovery || (discovery.finished && Date.now() - discovery.finished > DISCOVERY_MAX_AGE)) {
            discovery = scanNetwork();
        }

        return discovery;
    }

    // Servers found so far, waiting until the scan ends or `timeoutMs` passes since it started
    function findServers(timeoutMs) {
        var scan = getDiscovery();
        var wait = Math.max(0, (timeoutMs || 0) - (Date.now() - scan.started));

        return new Promise(function (resolve) {
            var timer = setTimeout(done, wait);

            function done() {
                clearTimeout(timer);
                resolve(scan.servers.slice());
            }

            scan.done.then(done);
        });
    }

    function postMessage() {
        console.log.apply(console, arguments);
    }

    window.NativeShell = {
        AppHost: {
            init: function () {
                postMessage('AppHost.init', AppInfo);
                return getSystemInfo().then(function () {
                    return AppInfo;
                });
            },

            appName: function () {
                postMessage('AppHost.appName', AppInfo.appName);
                return AppInfo.appName;
            },

            appVersion: function () {
                postMessage('AppHost.appVersion', AppInfo.appVersion);
                return AppInfo.appVersion;
            },

            deviceId: function () {
                postMessage('AppHost.deviceId', AppInfo.deviceId);
                return AppInfo.deviceId;
            },

            deviceName: function () {
                postMessage('AppHost.deviceName', AppInfo.deviceName);
                return AppInfo.deviceName;
            },

            exit: function () {
                postMessage('AppHost.exit');
                tryCall('exit', function () {
                    tizen.application.getCurrentApplication().exit();
                });
            },

            getDefaultLayout: function () {
                postMessage('AppHost.getDefaultLayout', 'tv');
                return 'tv';
            },

            getDeviceProfile: function (profileBuilder) {
                postMessage('AppHost.getDeviceProfile');
                return profileBuilder(getProfileOptions());
            },

            screen: function () {
                return systeminfo ? {
                    width: systeminfo.resolutionWidth,
                    height: systeminfo.resolutionHeight
                } : null;
            },

            supports: function (command) {
                var isSupported = !!command && SupportedFeatures.indexOf(command.toLowerCase()) != -1;
                postMessage('AppHost.supports', {
                    command: command,
                    isSupported: isSupported
                });
                return isSupported;
            }
        },

        findServers: function (timeoutMs) {
            postMessage('findServers', timeoutMs);
            return findServers(timeoutMs);
        },

        downloadFile: function (url) {
            postMessage('downloadFile', { url: url });
        },

        enableFullscreen: function () {
            postMessage('enableFullscreen');
        },

        disableFullscreen: function () {
            postMessage('disableFullscreen');
        },

        getPlugins: function () {
            postMessage('getPlugins');
            return [];
        },

        openUrl: function (url, target) {
            postMessage('openUrl', {
                url: url,
                target: target
            });

            // Open in the system browser
            tryCall('openUrl', function () {
                var appControl = new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/view', url);
                tizen.application.launchAppControl(appControl, null, null, function (err) {
                    console.warn('[Tizen] openUrl failed', err);
                });
            });
        },

        updateMediaSession: function (mediaInfo) {
            postMessage('updateMediaSession', { mediaInfo: mediaInfo });
        },

        hideMediaSession: function () {
            postMessage('hideMediaSession');
        }
    };

    // "Add server" page: offer the servers found on the network

    var DISCOVERY_TEXTS = {
        en: {
            found: 'Found on your network',
            searching: 'Searching for servers on your network…',
            none: 'No servers found on your network. Enter the address below.'
        },
        ru: {
            found: 'Найдены в локальной сети',
            searching: 'Поиск серверов в локальной сети…',
            none: 'В локальной сети серверы не найдены. Введите адрес ниже.'
        }
    };

    function discoveryText(key) {
        var language = String(navigator.language || 'en').slice(0, 2).toLowerCase();
        return (DISCOVERY_TEXTS[language] || DISCOVERY_TEXTS.en)[key];
    }

    function escapeHtml(text) {
        return String(text).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c];
        });
    }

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

        function render(scan) {
            if (!document.body.contains(box)) {
                return false;
            }

            var html;

            if (scan.servers.length) {
                html = '<h3>' + escapeHtml(discoveryText('found')) + '</h3>' + scan.servers.map(function (server) {
                    return '<button is="emby-button" type="button" class="raised block button-alt tizenFoundServer" data-address="'
                        + escapeHtml(server.Address) + '"><span>' + escapeHtml(server.Name) + ' — '
                        + escapeHtml(server.Address.replace(/^https?:\/\//, '')) + '</span></button>';
                }).join('');
            } else {
                html = '<div class="fieldDescription">' + escapeHtml(discoveryText(scan.finished ? 'none' : 'searching')) + '</div>';
            }

            box.innerHTML = html + '<br />';
            return true;
        }

        var scan = getDiscovery();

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

    // Search early: jellyfin-web asks for servers on every start
    window.addEventListener('load', getDiscovery);

    // Remote control keys

    var supportedKeys;

    function isKeySupported(keyName) {
        if (supportedKeys === undefined) {
            supportedKeys = tryCall('tvinputdevice.getSupportedKeys', function () {
                return tizen.tvinputdevice.getSupportedKeys().map(function (key) {
                    return key.name;
                });
            }, null);
        }

        // Assume supported, if the list is not available
        return !supportedKeys || supportedKeys.indexOf(keyName) !== -1;
    }

    function registerKey(keyName) {
        return tryCall('tvinputdevice.registerKey(' + keyName + ')', function () {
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
            tryCall('tvinputdevice.unregisterKey(' + PLAY_PAUSE_KEY + ')', function () {
                tizen.tvinputdevice.unregisterKey(PLAY_PAUSE_KEY);
            });
            isPlayPauseRegistered = false;
        }
    }

    function updateKeys() {
        // Disable on-screen playback control, if available on the page
        setPlayPauseKeyRegistered(location.hash.indexOf('/queue') !== -1 || location.hash.indexOf('/video') !== -1);
    }

    window.addEventListener('load', function () {
        registerKeys(MEDIA_KEYS);
        updateKeys();
    });

    window.addEventListener('viewshow', updateKeys);

    // jellyfin-web doesn't recognize the 'MediaPause' key of Tizen. Forward it as a 'Pause' key.
    window.addEventListener('keydown', function (e) {
        if (e.keyCode !== MEDIA_PAUSE_KEY_CODE || e.code === 'Pause') {
            return;
        }

        var pauseEvent = tryCall('KeyboardEvent', function () {
            return new KeyboardEvent('keydown', {
                key: 'Pause',
                code: 'Pause',
                bubbles: true,
                cancelable: true
            });
        });

        if (!pauseEvent) {
            return;
        }

        e.preventDefault();
        e.stopImmediatePropagation();

        (e.target || document.body).dispatchEvent(pauseEvent);
    }, true);

    // Screensaver: the system screensaver must be disabled during playback

    var playingMedia = [];
    var isScreenSaverEnabled = true;

    function setScreenSaverEnabled(enabled) {
        if (enabled === isScreenSaverEnabled || !hasWebApi('appcommon')) {
            return;
        }

        var appcommon = webapis.appcommon;

        tryCall('appcommon.setScreenSaver', function () {
            var State = appcommon.AppCommonScreenSaverState;
            appcommon.setScreenSaver(enabled ? State.SCREEN_SAVER_ON : State.SCREEN_SAVER_OFF, null, function (err) {
                console.warn('[Tizen] appcommon.setScreenSaver failed', err);
            });
            isScreenSaverEnabled = enabled;
        });
    }

    function onMediaStateChange(e) {
        var media = e.target;

        if (!(media instanceof HTMLMediaElement)) {
            return;
        }

        var index = playingMedia.indexOf(media);
        var isPlaying = !media.paused && !media.ended;

        if (isPlaying && index === -1) {
            playingMedia.push(media);
        } else if (!isPlaying && index !== -1) {
            playingMedia.splice(index, 1);
        }

        setScreenSaverEnabled(playingMedia.length === 0);
    }

    // Media events don't bubble, so listen to them in the capture phase
    ['playing', 'pause', 'ended', 'emptied', 'abort', 'error'].forEach(function (type) {
        document.addEventListener(type, onMediaStateChange, true);
    });

    // App lifecycle (multitasking)

    var hiddenSince = null;

    function hasActivePlayback() {
        if (location.hash.indexOf('/video') !== -1) {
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

    document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
            hiddenSince = Date.now();

            // JavaScript is paused while the app is hidden: pause the playback, like the Return key does
            playingMedia.slice().forEach(function (media) {
                tryCall('pause', function () {
                    media.pause();
                });
            });
        } else if (hiddenSince !== null) {
            var hiddenTime = Date.now() - hiddenSince;
            hiddenSince = null;

            if (hiddenTime >= RELOAD_AFTER_HIDDEN && !hasActivePlayback()) {
                console.log('[Tizen] App was hidden for ' + Math.round(hiddenTime / 1000) + 's: reloading');
                location.reload();
            }
        }
    });

    // UI scale: with the fullscreen base screen resolution (ultra-wide screen support), some TVs (e.g. 8K)
    // render the app in a resolution higher than 1080p, making the UI too small. Scale the fonts to compensate.

    var uiScaleStyle;

    function updateUiScale() {
        var scale = Math.min(window.innerWidth, window.innerHeight) / BASE_HEIGHT;
        var css = '';

        if (scale > 1.05) {
            css = 'html.layout-tv{font-size:' + (TV_LAYOUT_FONT_SIZE * scale).toFixed(2) + '%}';
        }

        if (!uiScaleStyle) {
            if (!css) {
                return;
            }

            uiScaleStyle = document.createElement('style');
            document.head.appendChild(uiScaleStyle);
        }

        if (uiScaleStyle.textContent !== css) {
            console.log('[Tizen] UI scale: ' + scale.toFixed(2));
            uiScaleStyle.textContent = css;
        }
    }

    updateUiScale();
    window.addEventListener('resize', updateUiScale);
})();
