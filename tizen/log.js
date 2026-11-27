/*
 * Log of the app: the recent console output is kept in memory and can be sent to the Jellyfin server
 * (POST /ClientLog/Document, Dashboard -> Logs). It's sent automatically after a playback error (setting `logUpload`)
 * and by hand from the client settings.
 */
(function (T) {
    'use strict';

    var MAX_LINES = 2000;
    var MAX_LINE_LENGTH = 2000;
    var MAX_DOCUMENT_SIZE = 900000; // the server accepts up to 1 MB
    var AUTO_UPLOAD_INTERVAL = 10 * 60 * 1000;

    var lines = [];
    var lastAutoUpload = 0;

    T.addTexts('en', {
        logSent: 'Log sent to the server: {0}',
        logNotSent: 'Log not sent: {0}',
        logNotSignedIn: 'sign in to a server first',
        logDisabled: 'log upload is disabled on the server'
    });
    T.addTexts('ru', {
        logSent: 'Журнал отправлен на сервер: {0}',
        logNotSent: 'Журнал не отправлен: {0}',
        logNotSignedIn: 'сначала войдите на сервер',
        logDisabled: 'приём журналов отключён на сервере'
    });

    // Hide access tokens: the log is readable by the server administrators
    function redact(text) {
        return text
            .replace(/((?:api_?key|ApiKey|X-Emby-Token|X-MediaBrowser-Token|access_?token)["']?\s*[=:]\s*["']?)[0-9a-zA-Z._-]{16,}/gi, '$1***')
            .replace(/(Token=")[^"]+"/g, '$1***"');
    }

    function stringify(value, depth) {
        if (value === null || value === undefined) {
            return String(value);
        }

        if (typeof value === 'string') {
            return value;
        }

        if (value instanceof Error) {
            return value.name + ': ' + value.message + (value.stack ? '\n' + value.stack : '');
        }

        if (typeof value === 'object') {
            if (depth > 2) {
                return '[object]';
            }

            try {
                var seen = [];
                return JSON.stringify(value, function (key, v) {
                    if (v && typeof v === 'object') {
                        if (seen.indexOf(v) !== -1) {
                            return '[circular]';
                        }
                        seen.push(v);
                        if (v.nodeType) {
                            return '[' + (v.nodeName || 'node') + ']';
                        }
                    }
                    return v;
                });
            } catch (err) {
                return String(value);
            }
        }

        return String(value);
    }

    function record(level, args) {
        var parts = [];

        for (var i = 0; i < args.length; i++) {
            parts.push(stringify(args[i], 0));
        }

        var line = parts.join(' ');
        if (line.length > MAX_LINE_LENGTH) {
            line = line.slice(0, MAX_LINE_LENGTH) + '…';
        }

        lines.push(new Date().toISOString() + ' [' + level + '] ' + line);

        if (lines.length > MAX_LINES) {
            lines.splice(0, lines.length - MAX_LINES);
        }
    }

    ['debug', 'log', 'info', 'warn', 'error'].forEach(function (level) {
        var original = console[level];

        if (typeof original !== 'function') {
            return;
        }

        console[level] = function () {
            try {
                record(level.toUpperCase(), arguments);
            } catch (err) {
                // never break the console
            }
            return original.apply(console, arguments);
        };
    });

    window.addEventListener('error', function (e) {
        record('ERROR', ['Uncaught ' + (e.message || 'error') + ' at ' + (e.filename || '?') + ':' + (e.lineno || 0), e.error || '']);
    });

    window.addEventListener('unhandledrejection', function (e) {
        record('ERROR', ['Unhandled rejection', e.reason]);
    });

    // Extra sections of the document (device info, codecs): name -> function returning text
    var sections = [];

    function document_() {
        var text = ['Jellyfin for Tizen log', 'Date: ' + new Date().toISOString(), 'User agent: ' + navigator.userAgent];

        sections.forEach(function (section) {
            var value = T.tryCall('log section ' + section.name, section.fn, '');
            if (value) {
                text.push('', '== ' + section.name, value);
            }
        });

        text.push('', '== Console (last ' + lines.length + ' lines)');

        var body = text.join('\n') + '\n' + lines.join('\n') + '\n';

        if (body.length > MAX_DOCUMENT_SIZE) {
            body = body.slice(0, 20000) + '\n[…]\n' + body.slice(body.length - MAX_DOCUMENT_SIZE + 20000);
        }

        return redact(body);
    }

    function post(text) {
        var api = window.ApiClient;

        if (!api || typeof api.accessToken !== 'function' || !api.accessToken()) {
            return Promise.reject(new Error(T.t('logNotSignedIn')));
        }

        return Promise.resolve(api.ajax({
            type: 'POST',
            url: api.getUrl('ClientLog/Document'),
            data: text,
            contentType: 'text/plain',
            dataType: 'json'
        })).then(function (result) {
            return (result && (result.FileName || result.fileName)) || '';
        }, function (err) {
            var status = err && err.status;
            throw new Error(status === 403 ? T.t('logDisabled') : 'HTTP ' + (status || 'error'));
        });
    }

    T.logs = {
        addSection: function (name, fn) {
            sections.push({ name: name, fn: fn });
        },

        lines: function () {
            return lines.slice();
        },

        text: document_,

        redact: redact,

        // Upload the log to the server. Resolves with the file name on the server.
        upload: function (reason) {
            console.log('[Tizen] Uploading the log (' + reason + ')');
            return post(document_()).then(function (fileName) {
                console.log('[Tizen] Log uploaded: ' + fileName);
                return fileName;
            });
        },

        autoUploadEnabled: function () {
            return T.settings.get('logUpload', 'auto') !== 'off';
        }
    };

    // Send the log after a playback error, at most once per AUTO_UPLOAD_INTERVAL
    function onPlaybackError(e, errorType) {
        console.error('[Tizen] Playback error: ' + errorType);

        if (!T.logs.autoUploadEnabled() || T.now() - lastAutoUpload < AUTO_UPLOAD_INTERVAL) {
            return;
        }

        lastAutoUpload = T.now();

        T.logs.upload('playback error ' + errorType).then(function (fileName) {
            T.toast(T.t('logSent', fileName));
        }, function (err) {
            console.warn('[Tizen] Log upload failed: ' + err.message);
        });
    }

    T.on('webready', function (web) {
        if (web.events && web.playbackManager) {
            web.events.on(web.playbackManager, 'playbackerror', onPlaybackError);
        }
    });
})(window.JellyfinTizen);
