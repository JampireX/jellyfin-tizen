/*
 * The TV: identity, panel, screen resolution, HDR.
 */
(function (T) {
    'use strict';

    function productinfo(method) {
        if (!T.hasWebApi('productinfo') || typeof webapis.productinfo[method] !== 'function') {
            return undefined;
        }

        return T.tryCall('productinfo.' + method, function () {
            return webapis.productinfo[method]();
        });
    }

    // Similar to jellyfin-web
    function generateDeviceId() {
        return btoa([navigator.userAgent, new Date().getTime()].join('|')).replace(/=/g, '1');
    }

    function getDeviceId() {
        // Use variable '_deviceId2' to mimic jellyfin-web. Without storage the id lives until the app is closed.
        var deviceId = T.tryCall('localStorage', function () {
            return localStorage.getItem('_deviceId2');
        }, null);

        if (!deviceId) {
            deviceId = generateDeviceId();
            T.tryCall('localStorage', function () {
                localStorage.setItem('_deviceId2', deviceId);
            });
        }

        return deviceId;
    }

    function getModel() {
        return productinfo('getRealModel') || productinfo('getModel') || '';
    }

    function getAppVersion() {
        return T.tryCall('getAppVersion', function () {
            return tizen.application.getCurrentApplication().appInfo.version;
        }, '0.0.0');
    }

    var model = getModel();

    T.appInfo = {
        deviceId: getDeviceId(),
        deviceName: model ? 'Samsung Smart TV (' + model + ')' : 'Samsung Smart TV',
        appName: 'Jellyfin for Tizen',
        appVersion: getAppVersion()
    };

    // Returns how many times the panel is larger than the app resolution (1080p)
    function getPanelScale() {
        if (productinfo('is8KPanelSupported')) {
            console.log('8K UHD is supported');
            return 4;
        }

        if (productinfo('isUdPanelSupported')) {
            console.log('4K UHD is supported');
            return 2;
        }

        console.log('UHD is not supported');
        return 1;
    }

    function getDisplayResolution() {
        return T.getPropertyValue('DISPLAY').then(function (display) {
            var width = (display && display.resolutionWidth) || window.screen.width || T.BASE_WIDTH;
            var height = (display && display.resolutionHeight) || window.screen.height || T.BASE_HEIGHT;

            // The app runs in 1080p on UHD panels, unless the native resolution is reported
            var scale = Math.min(width, height) > T.BASE_HEIGHT ? 1 : getPanelScale();

            return {
                width: Math.floor(width * scale),
                height: Math.floor(height * scale)
            };
        });
    }

    var screen = null;
    var screenPromise = null;

    var supportsHdr;
    var isOled;

    T.device = {
        model: function () {
            return model;
        },

        // Resolution of the panel (PANEL since Tizen 5.5, else DISPLAY x panel scale)
        loadScreen: function () {
            if (!screenPromise) {
                screenPromise = T.getPropertyValue('PANEL').then(function (panel) {
                    if (panel && panel.panelWidth > 0 && panel.panelHeight > 0) {
                        return { width: panel.panelWidth, height: panel.panelHeight };
                    }

                    return getDisplayResolution();
                }).then(function (resolution) {
                    console.log('Screen resolution: ' + resolution.width + 'x' + resolution.height);
                    screen = resolution;
                    return screen;
                }).catch(function (err) {
                    console.warn('[Tizen] screen resolution failed', err);
                    return null;
                });
            }

            return screenPromise;
        },

        screen: function () {
            return screen;
        },

        // true / false, or null if unknown
        supportsHdr: function () {
            if (supportsHdr === undefined) {
                supportsHdr = null;

                if (T.hasWebApi('avinfo') && typeof webapis.avinfo.isHdrTvSupport === 'function') {
                    supportsHdr = T.tryCall('avinfo.isHdrTvSupport', function () {
                        return webapis.avinfo.isHdrTvSupport();
                    }, null);
                }

                console.log('HDR is ' + (supportsHdr === null ? 'unknown' : (supportsHdr ? 'supported' : 'not supported')));
            }

            return supportsHdr;
        },

        // OLED panel (productinfo.isOledPanelSupported, Tizen 8+)
        isOled: function () {
            if (isOled === undefined) {
                isOled = productinfo('isOledPanelSupported') === true;
            }

            return isOled;
        },

        summary: function () {
            return [
                'App: ' + T.appInfo.appName + ' ' + T.appInfo.appVersion,
                'Model: ' + (model || '?') + ' (' + (productinfo('getModelCode') || '?') + ')',
                'Firmware: ' + (productinfo('getFirmware') || '?'),
                'Tizen: ' + (T.tizenVersion || '?'),
                'Screen: ' + (screen ? screen.width + 'x' + screen.height : '?') + ', window ' + window.innerWidth + 'x' + window.innerHeight,
                'HDR: ' + T.device.supportsHdr() + ', OLED: ' + T.device.isOled()
            ].join('\n');
        }
    };

    T.logs.addSection('Device', T.device.summary);
})(window.JellyfinTizen);
