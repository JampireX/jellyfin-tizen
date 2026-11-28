/*
 * Jellyfin for Tizen: the adapter between Jellyfin Web and the TV.
 *
 * The adapter is split into modules (see modules.json) that share the `window.JellyfinTizen` namespace. The build
 * (gulpfile.js) joins them in the order of modules.json into www/tizen.js, loaded by index.html before Jellyfin Web.
 *
 * NOTE: These files are not transpiled. Keep them ES5: the oldest supported TVs run Chromium 47.
 */
(function () {
    'use strict';

    var T = window.JellyfinTizen = window.JellyfinTizen || {};

    console.log('Tizen adapter');

    // Base resolution of the web app: the UI is designed for 1920x1080
    T.BASE_WIDTH = 1920;
    T.BASE_HEIGHT = 1080;

    // Timeout for platform queries, so that a stuck API doesn't block the app
    T.SYSTEMINFO_TIMEOUT = 2000;

    T.tryCall = function (name, fn, fallback) {
        try {
            return fn();
        } catch (err) {
            console.warn('[Tizen] ' + name + ' failed', err);
            return fallback;
        }
    };

    T.hasWebApi = function (name) {
        return typeof webapis !== 'undefined' && !!webapis && !!webapis[name];
    };

    // Tizen version from the user agent, e.g. 6.5 (0 if unknown)
    T.tizenVersion = (function () {
        var match = /Tizen (\d+)\.(\d+)/.exec(navigator.userAgent || '');
        return match ? parseInt(match[1], 10) + parseInt(match[2], 10) / 10 : 0;
    })();

    // Value of a SystemInfo property, or null on error or timeout
    T.getPropertyValue = function (property) {
        return new Promise(function (resolve) {
            var timeout = setTimeout(function () {
                console.warn('[Tizen] systeminfo ' + property + ' timed out');
                resolve(null);
            }, T.SYSTEMINFO_TIMEOUT);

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
    };

    // Settings of the adapter (localStorage, prefix "tizen-")
    T.settings = {
        get: function (name, fallback) {
            var value = T.tryCall('localStorage', function () {
                return localStorage.getItem('tizen-' + name);
            }, null);
            return value === null || value === undefined ? fallback : value;
        },
        set: function (name, value) {
            T.tryCall('localStorage', function () {
                localStorage.setItem('tizen-' + name, String(value));
            });
            T.emit('settingchange', name);
        }
    };

    // Events between the modules
    var listeners = {};

    T.on = function (name, fn) {
        (listeners[name] = listeners[name] || []).push(fn);
    };

    T.off = function (name, fn) {
        var list = listeners[name] || [];
        var index = list.indexOf(fn);
        if (index !== -1) {
            list.splice(index, 1);
        }
    };

    T.emit = function (name, data) {
        (listeners[name] || []).slice().forEach(function (fn) {
            T.tryCall('listener of ' + name, function () {
                fn(data);
            });
        });
    };

    // Jellyfin Web modules (events, playbackManager, appRouter, inputManager, toast, ...). Jellyfin Web gives them to
    // plugins: the AVPlay player plugin passes them here (see avplay.js), the `webready` event announces them.
    T.web = null;

    T.setWebModules = function (modules) {
        if (!T.web && modules) {
            T.web = modules;
            T.emit('webready', modules);
        }
    };

    // Texts in the display language chosen in Jellyfin Web, else the language of the TV (English if not translated)
    var texts = { en: {} };

    T.addTexts = function (language, values) {
        var target = texts[language] = texts[language] || {};
        for (var key in values) {
            if (Object.prototype.hasOwnProperty.call(values, key)) {
                target[key] = values[key];
            }
        }
    };

    // Jellyfin Web's current culture (globalize.getCurrentLocale(), e.g. "ru", "en-us"), set once the user settings
    // are loaded; navigator.language until then
    T.language = function () {
        var globalize = T.web && T.web.globalize;
        var locale = globalize && typeof globalize.getCurrentLocale === 'function'
            ? T.tryCall('globalize.getCurrentLocale', function () {
                return globalize.getCurrentLocale();
            }, null)
            : null;

        return String(locale || navigator.language || 'en').slice(0, 2).toLowerCase();
    };

    T.t = function (key) {
        var text = (texts[T.language()] || {})[key];
        if (text === undefined) {
            text = texts.en[key] === undefined ? key : texts.en[key];
        }

        for (var i = 1; i < arguments.length; i++) {
            text = text.split('{' + (i - 1) + '}').join(String(arguments[i]));
        }

        return text;
    };

    T.escapeHtml = function (text) {
        return String(text).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c];
        });
    };

    // CSS of the adapter, added once per id
    T.addStyle = function (id, css) {
        if (!document.getElementById(id)) {
            var style = document.createElement('style');
            style.id = id;
            style.textContent = css;
            document.head.appendChild(style);
        }
    };

    // A toast of Jellyfin Web, if available
    T.toast = function (text) {
        if (T.web && T.web.toast) {
            T.tryCall('toast', function () {
                T.web.toast(text);
            });
        }
    };

    // Overridable in tests
    T.reloadPage = function () {
        location.reload();
    };

    T.now = function () {
        return Date.now();
    };
})();
