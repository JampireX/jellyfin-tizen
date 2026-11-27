/*
 * Log of the app: the recent console output is kept in memory and can be sent to the Jellyfin server
 * (POST /ClientLog/Document, Dashboard -> Logs). It's sent automatically after a playback error (setting `logUpload`)
 * and by hand from the client settings.
 */
(function (T) {
    'use strict';

    var MAX_LINES = 2000;
    var MAX_LINE_LENGTH = 2000;
    var MAX_DEPTH = 3; // nesting of logged objects
    var MAX_DOCUMENT_SIZE = 900000; // UTF-8 bytes: the server accepts up to 1,000,000
    var DOCUMENT_HEAD = 20000; // kept from the start of a document that is too big (device info, codecs)
    var AUTO_UPLOAD_INTERVAL = 10 * 60 * 1000;

    var lines = [];
    var lastAutoUpload = 0;
    var uploading = null;

    T.addTexts('en', {
        logSent: 'Log sent to the server: {0}',
        logNotSent: 'Log not sent: {0}',
        logNotSignedIn: 'sign in to a server first',
        logDisabled: 'log upload is disabled on the server',
        logTimeout: 'the server does not answer'
    });
    T.addTexts('ru', {
        logSent: 'Журнал отправлен на сервер: {0}',
        logNotSent: 'Журнал не отправлен: {0}',
        logNotSignedIn: 'сначала войдите на сервер',
        logDisabled: 'приём журналов отключён на сервере',
        logTimeout: 'сервер не отвечает'
    });

    // Hide access tokens: the log is readable by the server administrators
    function redact(text) {
        return text
            .replace(/((?:api_?key|ApiKey|X-Emby-Token|X-MediaBrowser-Token|access_?token)["']?\s*[=:]\s*["']?)[0-9a-zA-Z._-]{16,}/gi, '$1***')
            .replace(/(Token=")[^"]+"/g, '$1***"');
    }

    function errorText(error) {
        return error.name + ': ' + error.message + (error.stack ? '\n' + error.stack : '');
    }

    // JSON of a value within budget.left characters, at most MAX_DEPTH levels deep. `stack` holds the objects being
    // serialised (a cycle); an object that is only referenced twice is serialised twice. Returns undefined for values
    // JSON leaves out (functions, undefined).
    function toJson(value, depth, stack, budget) {
        var type = typeof value;
        var text;

        if (budget.left <= 0) {
            return '"…"';
        }

        if (value === null || type === 'boolean') {
            text = String(value);
        } else if (type === 'number') {
            text = isFinite(value) ? String(value) : 'null';
        } else if (type === 'string') {
            text = JSON.stringify(value.length > budget.left ? value.slice(0, budget.left) + '…' : value);
        } else if (type !== 'object') {
            return undefined;
        } else if (value.nodeType) {
            text = '"[' + (value.nodeName || 'node') + ']"';
        } else if (value instanceof Error) {
            return toJson(errorText(value), depth, stack, budget);
        } else if (typeof value.toJSON === 'function') {
            // e.g. Date. Not through T.tryCall: its warning would be logged from inside the log.
            var json;
            try {
                json = value.toJSON();
            } catch (err) {
                json = '[toJSON failed]';
            }
            return json !== null && typeof json === 'object' ? toJsonObject(json, depth, stack, budget) : toJson(json, depth, stack, budget);
        } else {
            return toJsonObject(value, depth, stack, budget);
        }

        budget.left -= text.length;
        return text;
    }

    function toJsonObject(value, depth, stack, budget) {
        var isArray = Array.isArray(value);

        if (stack.indexOf(value) !== -1) {
            return toJson('[circular]', depth, stack, budget);
        }

        if (depth >= MAX_DEPTH) {
            return toJson(isArray ? '[array]' : '[object]', depth, stack, budget);
        }

        var keys = isArray ? null : Object.keys(value);
        var count = isArray ? value.length : keys.length;
        var parts = [];

        budget.left -= 2;
        stack.push(value);

        for (var i = 0; i < count && budget.left > 0; i++) {
            var key = isArray ? i : keys[i];
            var item = toJson(value[key], depth + 1, stack, budget);

            if (isArray) {
                parts.push(item === undefined ? 'null' : item);
            } else if (item !== undefined) {
                var name = JSON.stringify(key) + ':';
                budget.left -= name.length;
                parts.push(name + item);
            }

            budget.left -= 1;
        }

        stack.pop();

        if (i < count) {
            parts.push('"…"');
        }

        return (isArray ? '[' : '{') + parts.join(',') + (isArray ? ']' : '}');
    }

    function stringify(value, budget) {
        if (value === null || value === undefined) {
            return String(value);
        }

        if (typeof value === 'string') {
            return value;
        }

        if (value instanceof Error) {
            return errorText(value);
        }

        if (typeof value === 'object') {
            try {
                return toJson(value, 0, [], budget);
            } catch (err) {
                return String(value);
            }
        }

        return String(value);
    }

    function record(level, args) {
        var parts = [];
        var budget = { left: MAX_LINE_LENGTH };

        for (var i = 0; i < args.length && budget.left > 0; i++) {
            var left = budget.left;
            var part = stringify(args[i], budget);
            // Objects are counted while serialised
            budget.left -= (budget.left === left ? part.length : 0) + 1;
            parts.push(part);
        }

        if (i < args.length) {
            parts.push('…');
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

        // Redacted before it's cut, so that a cut can't leave a token unrecognisable
        return fitDocument(redact(text.join('\n') + '\n' + lines.join('\n') + '\n'), MAX_DOCUMENT_SIZE);
    }

    // UTF-8 size of one UTF-16 code unit (a surrogate pair is 4 bytes: 2 + 2)
    function utf8Size(code) {
        return code < 0x80 ? 1 : (code < 0x800 || (code >= 0xD800 && code <= 0xDFFF) ? 2 : 3);
    }

    function utf8Length(text) {
        var size = 0;

        for (var i = 0; i < text.length; i++) {
            size += utf8Size(text.charCodeAt(i));
        }

        return size;
    }

    // The start (DOCUMENT_HEAD characters) and as much of the end as fits in maxBytes of UTF-8
    function fitDocument(body, maxBytes) {
        if (body.length <= maxBytes / 3 || utf8Length(body) <= maxBytes) {
            return body;
        }

        var head = body.slice(0, DOCUMENT_HEAD) + '\n[…]\n';
        var left = maxBytes - utf8Length(head);
        var start = body.length;

        while (start > DOCUMENT_HEAD && left - utf8Size(body.charCodeAt(start - 1)) >= 0) {
            left -= utf8Size(body.charCodeAt(--start));
        }

        // Don't start with the second half of a surrogate pair
        var code = body.charCodeAt(start);
        if (code >= 0xDC00 && code <= 0xDFFF) {
            start++;
        }

        return head + body.slice(start);
    }

    function post(text) {
        var api = window.ApiClient;

        if (!api || typeof api.accessToken !== 'function' || !api.accessToken()) {
            return Promise.reject(new Error(T.t('logNotSignedIn')));
        }

        var request = Promise.resolve(api.ajax({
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

        // An unreachable server: the request may take minutes to fail
        var timer;
        var timeout = new Promise(function (resolve, reject) {
            timer = setTimeout(function () {
                reject(new Error(T.t('logTimeout')));
            }, T.logs.timeout);
        });

        return Promise.race([request, timeout]).then(function (fileName) {
            clearTimeout(timer);
            return fileName;
        }, function (err) {
            clearTimeout(timer);
            throw err;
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

        utf8Length: utf8Length,

        // Time to wait for the server (ms)
        timeout: 30000,

        isUploading: function () {
            return !!uploading;
        },

        // Upload the log to the server. Resolves with the file name on the server. While an upload is running, its
        // promise is returned instead of starting another one.
        upload: function (reason) {
            if (uploading) {
                return uploading;
            }

            console.log('[Tizen] Uploading the log (' + reason + ')');

            function done() {
                uploading = null;
            }

            uploading = post(document_()).then(function (fileName) {
                done();
                console.log('[Tizen] Log uploaded: ' + fileName);
                return fileName;
            }, function (err) {
                done();
                throw err;
            });

            return uploading;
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
