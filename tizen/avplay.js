/*
 * Video and audio player on Samsung AVPlay (webapis.avplay), a Jellyfin Web player plugin.
 *
 * AVPlay is the native player of the TV: it plays formats the HTML5 player of some TVs doesn't (e.g. 2025 TVs with
 * Tizen 9 after firmware updates, FLAC, MKV). It's used according to the client setting "Video player":
 * Auto (Tizen 9+), AVPlay or HTML5. Theme videos (not fullscreen) stay on the HTML5 player.
 *
 * The video is drawn by the TV on a plane below the web page: the page is transparent during playback. Subtitles are
 * drawn over it from text: the server delivers them as JSON, also those embedded in the file (the profile has no
 * Embed subtitle profiles; image subtitles are burnt in, see profile.js).
 *
 * AVPlay accepts no other call while a seek runs: such calls wait for the end of the seek (_whenIdle).
 */
(function (T) {
    'use strict';

    var TICKS_PER_MS = 10000;
    var CONTAINER_CLASS = 'tizenAvplayContainer';
    var VIDEO_CLASS = 'tizenAvplayVideo';

    var DISPLAY_METHODS = {
        auto: 'PLAYER_DISPLAY_MODE_AUTO_ASPECT_RATIO',
        fill: 'PLAYER_DISPLAY_MODE_FULL_SCREEN'
    };

    var CSS = [
        '.' + CONTAINER_CLASS + '{position:fixed;top:0;left:0;right:0;bottom:0;pointer-events:none;background:transparent}',
        '.' + CONTAINER_CLASS + '-onTop{z-index:1000;background:#000}',
        '.tizenAvplaySubtitles{position:absolute;left:5%;right:5%;bottom:8%;text-align:center}',
        // The secondary subtitles (e.g. the original language) above the primary ones, like Jellyfin Web
        '.tizenAvplaySubtitlesSecondary{display:inline-block;color:#fff;font-size:4.2vh;line-height:1.25;white-space:pre-line;',
        'text-shadow:0 0 .2em #000,.05em .05em .1em #000;padding:0 .25em;margin-bottom:.4em}',
        '.tizenAvplaySubtitlesSecondary:empty{display:none}',
        '.tizenAvplaySubtitlesText{display:inline-block;color:#fff;font-size:5vh;line-height:1.25;white-space:pre-line;',
        'text-shadow:0 0 .2em #000,.05em .05em .1em #000;padding:0 .25em}',
        '.tizenAvplaySubtitlesText:empty{display:none}',
        'html.' + VIDEO_CLASS + ',html.' + VIDEO_CLASS + ' body{background:transparent!important}'
    ].join('');

    var current = null;

    function avplay() {
        return webapis.avplay;
    }

    function getState() {
        return T.tryCall('avplay.getState', function () {
            return avplay().getState();
        }, 'NONE');
    }

    T.avplay = {
        isAvailable: function () {
            return T.hasWebApi('avplay');
        },

        // 'auto' (AVPlay on Tizen 9+), 'avplay' or 'html'
        mode: function () {
            return T.settings.get('player', 'auto');
        },

        setMode: function (mode) {
            T.settings.set('player', mode);
        },

        isEnabled: function () {
            if (!T.avplay.isAvailable()) {
                return false;
            }

            var mode = T.avplay.mode();

            if (mode === 'avplay') {
                return true;
            }

            if (mode === 'html') {
                return false;
            }

            return T.tizenVersion >= 9;
        },

        isActive: function () {
            return !!current && !!current._options;
        },

        // ms: a seek before the start (in IDLE) that never answers doesn't block the start, nor any seek the player
        timeouts: { startSeek: 3000, seek: 10000 }
    };

    // Rectangle of the whole window, in the 1920-wide coordinates of setDisplayRect
    function displayRect() {
        var width = document.documentElement.clientWidth || window.innerWidth || T.BASE_WIDTH;
        var height = document.documentElement.clientHeight || window.innerHeight || T.BASE_HEIGHT;
        var scale = T.BASE_WIDTH / width;
        return [0, 0, T.BASE_WIDTH, Math.round(height * scale)];
    }

    function ensureObject() {
        var element = document.getElementById('tizenAvplayObject');

        if (!element) {
            element = document.createElement('object');
            element.id = 'tizenAvplayObject';
            element.setAttribute('type', 'application/avplayer');
            element.setAttribute('style', 'position:fixed;left:0;top:0;width:100%;height:100%;pointer-events:none');
            // First in the page: it must not cover the UI drawn over the video
            document.body.insertBefore(element, document.body.firstChild);
        }

        return element;
    }

    function streamsOfType(mediaSource, type, embeddedOnly) {
        return ((mediaSource && mediaSource.MediaStreams) || []).filter(function (s) {
            return s.Type === type && (!embeddedOnly || !s.IsExternal);
        });
    }

    // AVPlay tracks of a type ('AUDIO', 'TEXT'), in file order
    function avplayTracks(type) {
        var tracks = T.tryCall('avplay.getTotalTrackInfo', function () {
            return avplay().getTotalTrackInfo();
        }, []) || [];

        return Array.prototype.slice.call(tracks).filter(function (t) {
            return t.type === type;
        }).sort(function (a, b) {
            return a.index - b.index;
        });
    }

    function normalizeText(text) {
        return String(text || '')
            .replace(/\\N/gi, '\n')
            .replace(/\r/g, '')
            .replace(/\{\\[^}]*\}/g, '') // ASS tags
            .replace(/<[^>]*>/g, ''); // HTML tags
    }

    function mediaErrorType(error) {
        var name = String((error && (error.name || error.type || error)) || '');

        if (/CONNECTION|NETWORK|NO_SUCH_FILE|INVALID_URI/i.test(name)) {
            return 'NETWORK_ERROR';
        }

        if (/NOT_SUPPORTED|NotSupported/i.test(name)) {
            return 'MEDIA_NOT_SUPPORTED';
        }

        return 'MEDIA_DECODE_ERROR';
    }

    function subtitleTrack() {
        return { index: -1, events: null, cursor: 0, ticks: 0 };
    }

    var SUBTITLE_ELEMENTS = ['.tizenAvplaySubtitlesText', '.tizenAvplaySubtitlesSecondary'];

    function startError(error) {
        var name = String((error && (error.name || error.type || error)) || 'PLAYER_ERROR');
        var err = new Error('AVPlay: ' + name + (error && error.message ? ' ' + error.message : ''));
        // Jellyfin Web retries with transcoding; NotSupportedError is reported as MEDIA_NOT_SUPPORTED
        err.name = /NOT_SUPPORTED|NotSupported/i.test(name) ? 'NotSupportedError' : 'AVPlayError';
        return err;
    }

    function AvplayPlayer(modules) {
        T.setWebModules(modules);

        this.name = 'AVPlay';
        this.type = 'mediaplayer';
        this.id = 'tizenavplay';
        // Before the HTML5 players of Jellyfin Web (priority 1)
        this.priority = -1;
        this.isLocalPlayer = true;
        this.isFetching = false;

        this._m = modules || {};
        this._session = 0;
        this._options = null;
        this._src = null;
        this._started = false;
        this._paused = false;
        this._currentTime = 0;
        this._duration = null;
        // Primary and secondary subtitle tracks: Jellyfin stream index and the events from the server
        this._subtitles = [subtitleTrack(), subtitleTrack()];
        this._fetches = 0;
        this._subtitleOffset = 0;
        this._showSubtitleOffset = false;
        this._audioIndex = null;
        this._seeking = false;
        this._nextSeek = null;
        this._seekAfterStart = null;
        this._afterSeek = [];
        this._buffering = false;
        this._pending = null;
        this._suspended = false;
        // The video page made the document transparent for this player (reset in destroy)
        this._transparent = false;

        current = this;
    }

    var P = AvplayPlayer.prototype;

    P._trigger = function (name, args) {
        var events = this._m.events;
        if (events) {
            events.trigger(this, name, args || []);
        }
    };

    P._loading = function (show) {
        var loading = this._m.loading;
        if (loading) {
            T.tryCall('loading', function () {
                if (show) {
                    loading.show();
                } else {
                    loading.hide();
                }
            });
        }
    };

    // Run `fn` (a method of the player) now, or after the running seek: AVPlay accepts no other call during a seek
    P._whenIdle = function (fn) {
        if (!this._seeking) {
            fn.call(this);
        } else if (this._afterSeek.indexOf(fn) === -1) {
            this._afterSeek.push(fn);
        }
    };

    P._flushAfterSeek = function () {
        var self = this;
        var queue = this._afterSeek;
        this._afterSeek = [];

        queue.forEach(function (fn) {
            T.tryCall('avplay after seek', function () {
                fn.call(self);
            });
        });
    };

    // Make AVPlay follow the paused state of the player
    P._syncPause = function () {
        var state = getState();
        var paused = this._paused;

        if (paused && state === 'PLAYING') {
            T.tryCall('avplay.pause', function () {
                avplay().pause();
            });
        } else if (!paused && (state === 'PAUSED' || state === 'READY')) {
            T.tryCall('avplay.play', function () {
                avplay().play();
            });
        }
    };

    // Loading indicator while AVPlay buffers a fullscreen video
    P._setBuffering = function (buffering) {
        if (this._buffering === buffering) {
            return;
        }

        this._buffering = buffering;

        if (this._isVideo && this._options && this._options.fullscreen) {
            this._loading(buffering);
        }
    };

    P._container = function () {
        return document.querySelector('.' + CONTAINER_CLASS);
    };

    P._createContainer = function (onTop) {
        T.addStyle('tizenAvplayStyle', CSS);

        var container = this._container();

        if (!container) {
            container = document.createElement('div');
            container.className = CONTAINER_CLASS;
            container.innerHTML = '<div class="tizenAvplaySubtitles"><div><div class="tizenAvplaySubtitlesSecondary"></div></div>'
                + '<div><div class="tizenAvplaySubtitlesText"></div></div></div>';
            document.body.insertBefore(container, document.body.firstChild);
        }

        container.classList.toggle(CONTAINER_CLASS + '-onTop', !!onTop);
        document.documentElement.classList.add(VIDEO_CLASS);
        return container;
    };

    P._removeContainer = function () {
        var container = this._container();

        if (container) {
            container.parentNode.removeChild(container);
        }

        document.documentElement.classList.remove(VIDEO_CLASS);
    };

    P._closeAvplay = function () {
        this._seeking = false;
        this._nextSeek = null;
        this._afterSeek = [];
        this._buffering = false;

        if (T.avplay.isAvailable() && getState() !== 'NONE') {
            T.tryCall('avplay.stop', function () {
                avplay().stop();
            });
            T.tryCall('avplay.close', function () {
                avplay().close();
            });
        }
    };

    // Called when the stream stops: by the end, an error or stop()
    P._release = function () {
        this._session++;
        this._closeAvplay();
        this._clearSubtitles();
        this._removeContainer();
        this._started = false;
        this._loading(false);
        T.emit('avplay:state', 'stopped');
    };

    P._listener = function (session) {
        var self = this;

        function active() {
            return session === self._session;
        }

        return {
            onbufferingstart: function () {
                // With the network speed the player measures: the log then shows why the video stops
                console.debug('[AVPlay] buffering' + (self._started ? networkSpeedText() : ''));
                // While starting, the loading indicator is already shown
                if (active() && self._started) {
                    self._setBuffering(true);
                    if (self._stalls && self._stalls.since === null) {
                        self._stalls.count++;
                        self._stalls.since = Date.now();
                    }
                }
            },
            onbufferingprogress: function (percent) {
                if (active() && self._stalls) {
                    self._stalls.percent = Number(percent) || 0;
                }
            },
            onbufferingcomplete: function () {
                console.debug('[AVPlay] buffering complete');
                if (active() && self._started) {
                    self._setBuffering(false);
                    if (self._stalls && self._stalls.since !== null) {
                        self._stalls.lastEnd = Date.now();
                        self._stalls.totalMs += self._stalls.lastEnd - self._stalls.since;
                        self._stalls.longestMs = Math.max(self._stalls.longestMs, self._stalls.lastEnd - self._stalls.since);
                        self._stalls.since = null;
                        console.debug('[AVPlay] buffering stops so far: ' + self._stalls.count + ', ' + seconds(self._stalls.totalMs) + ' s in total');
                    }
                }
            },
            oncurrentplaytime: function (ms) {
                if (active() && !self._seeking) {
                    self._currentTime = ms;
                    self._renderSubtitles();
                    self._trigger('timeupdate');
                }
            },
            onstreamcompleted: function () {
                if (active()) {
                    console.log('[AVPlay] stream completed');
                    self._onEnded();
                }
            },
            onevent: function (type, data) {
                console.debug('[AVPlay] event ' + type + ' ' + (data || ''));
                var bitrate = /BITRATE:(\d+)/.exec(String(data || ''));
                if (active() && self._stalls && bitrate && String(type).indexOf('BITRATE') !== -1) {
                    self._stalls.bitrate = Number(bitrate[1]);
                }
            },
            onerror: function (type) {
                if (active()) {
                    console.error('[AVPlay] error ' + type);
                    self._onError(type);
                }
            },
            onerrormsg: function (type, message) {
                console.error('[AVPlay] error ' + type + ': ' + message);
            },
            // Subtitles are drawn by the player from the server's text (setSilentSubtitle)
            onsubtitlechange: function () {},
            ondrmevent: function () {}
        };
    };

    P.canPlayMediaType = function (mediaType) {
        return T.avplay.isEnabled() && /^(video|audio)$/i.test(mediaType || '');
    };

    P.canPlayItem = function (item, playOptions) {
        if (!T.avplay.isEnabled()) {
            return false;
        }

        // Theme videos play behind the page: leave them to the HTML5 player
        if (item && item.MediaType === 'Video' && playOptions && playOptions.fullscreen === false) {
            return false;
        }

        return true;
    };

    P.supportsPlayMethod = function () {
        return true;
    };

    P.getDeviceProfile = function (item) {
        var appHost = this._m.appHost;

        if (!appHost) {
            return Promise.reject(new Error('appHost is not available'));
        }

        // Jellyfin Web builds the profile through NativeShell.AppHost.getDeviceProfile synchronously
        T.profile.target = 'avplay';
        try {
            return Promise.resolve(appHost.getDeviceProfile(item));
        } finally {
            T.profile.target = null;
        }
    };

    P.currentSrc = function () {
        return this._src;
    };

    P.play = function (options) {
        var self = this;
        var session = ++this._session;
        var mediaSource = options.mediaSource || {};
        var isVideo = (options.mediaType || (options.item && options.item.MediaType)) !== 'Audio';
        // A new stream while paused plays: the UI is told with 'unpause' (like the media element's 'play' event)
        var wasPaused = this._started && this._paused;

        // A new stream of the same item (seek in a transcode, other audio track): close the previous one
        this._closeAvplay();
        this._clearSubtitles();
        this._resolvePending();

        this._options = options;
        this._src = options.url;
        this._isVideo = isVideo;
        this._started = false;
        this._paused = false;
        // Stalls of this stream, for the playback info
        this._stalls = { count: 0, totalMs: 0, since: null, lastEnd: null, bitrate: null, percent: 0, longestMs: 0, startedAt: Date.now() };
        this._currentTime = Math.floor((options.playerStartPositionTicks || 0) / TICKS_PER_MS);
        this._duration = mediaSource.RunTimeTicks ? Math.floor(mediaSource.RunTimeTicks / TICKS_PER_MS) : null;
        this._seekAfterStart = null;
        this._audioIndex = options.playMethod === 'Transcode' ? null : mediaSource.DefaultAudioStreamIndex;

        var subtitle = this._subtitleStream(mediaSource.DefaultSubtitleStreamIndex);
        this._subtitles[0].index = subtitle && subtitle.DeliveryMethod !== 'Encode' ? subtitle.Index : -1;
        // Checked when it's loaded: it must pair with the primary track
        this._subtitles[1].index = mediaSource.DefaultSecondarySubtitleStreamIndex >= 0 ? mediaSource.DefaultSecondarySubtitleStreamIndex : -1;

        if (options.resetSubtitleOffset !== false) {
            this.resetSubtitleOffset();
        }

        ensureObject();

        if (isVideo) {
            this._createContainer(options.fullscreen);
            this._transparent = this._transparent || !!options.fullscreen;
        }

        if (options.fullscreen) {
            this._loading(true);
        }

        console.log('[AVPlay] playing ' + options.url);

        return new Promise(function (resolve, reject) {
            self._pending = { resolve: resolve, reject: reject, session: session };

            var player = avplay();

            try {
                player.open(options.url);
                player.setListener(self._listener(session));

                if (isVideo) {
                    var rect = displayRect();
                    player.setDisplayRect(rect[0], rect[1], rect[2], rect[3]);
                    player.setDisplayMethod(DISPLAY_METHODS[self.getAspectRatio()] || DISPLAY_METHODS.auto);
                }
            } catch (err) {
                self._failStart(session, err);
                return;
            }

            var prepared = false;
            var seekTimer = null;

            function prepare() {
                clearTimeout(seekTimer);

                if (prepared || session !== self._session) {
                    return;
                }

                prepared = true;

                try {
                    player.prepareAsync(function () {
                        if (session !== self._session) {
                            return;
                        }

                        try {
                            var duration = player.getDuration();
                            if (duration > 0) {
                                self._duration = duration;
                            }

                            // Paused while loading: stay paused (READY) until unpause()
                            if (!self._paused) {
                                player.play();
                            }
                        } catch (err) {
                            self._failStart(session, err);
                            return;
                        }

                        self._onStarted(session, wasPaused);
                    }, function (err) {
                        self._failStart(session, err);
                    });
                } catch (err) {
                    self._failStart(session, err);
                }
            }

            function seekLater(reason) {
                if (session !== self._session || prepared) {
                    return;
                }

                console.warn('[AVPlay] seek before start failed', reason);
                // Unless the user seeked meanwhile
                if (self._seekAfterStart === null) {
                    self._seekAfterStart = start;
                }
                prepare();
            }

            var start = self._currentTime;

            if (start > 0) {
                // The start position is set before prepare; if the TV refuses or doesn't answer, seek after the start
                seekTimer = setTimeout(function () {
                    seekLater('no answer');
                }, T.avplay.timeouts.startSeek);

                try {
                    player.seekTo(start, prepare, seekLater);
                } catch (err) {
                    seekLater(err);
                }
            } else {
                prepare();
            }
        });
    };

    P._resolvePending = function () {
        if (this._pending) {
            var pending = this._pending;
            this._pending = null;
            // An aborted start is not an error (like an aborted play() of a media element)
            pending.resolve();
        }
    };

    P._failStart = function (session, error) {
        if (session !== this._session) {
            return;
        }

        console.error('[AVPlay] start failed', error);

        var pending = this._pending;
        this._pending = null;
        this._release();

        if (pending) {
            pending.reject(startError(error));
        }
    };

    P._onStarted = function (session, wasPaused) {
        var self = this;
        var options = this._options;
        var pending = this._pending;

        this._pending = null;
        this._started = true;
        this._loading(false);
        T.emit('avplay:state', this._paused ? 'paused' : 'playing');

        if (pending) {
            pending.resolve();
        }

        function afterOsd() {
            if (session !== self._session) {
                return;
            }

            var container = self._container();
            if (container) {
                container.classList.remove(CONTAINER_CLASS + '-onTop');
            }

            if (self._seekAfterStart !== null) {
                var position = self._seekAfterStart;
                self._seekAfterStart = null;
                self.currentTime(position);
            }

            // After the seek, if any
            self._applySubtitles();

            if (self._audioIndex != null) {
                self.setAudioStreamIndex(self._audioIndex);
            }
        }

        var appRouter = this._m.appRouter;

        if (this._isVideo && options && options.fullscreen && appRouter) {
            Promise.resolve(appRouter.showVideoOsd()).then(afterOsd, afterOsd);
        } else {
            afterOsd();
        }

        if (!this._paused) {
            this._trigger('playing');

            if (wasPaused) {
                this._trigger('unpause');
            }
        }
    };

    P._onEnded = function () {
        var stopInfo = { src: this._src };

        this._release();
        this._options = null;
        this._src = null;
        this._trigger('stopped', [stopInfo]);
    };

    P._onError = function (type) {
        if (!this._started) {
            this._failStart(this._session, { name: type });
            return;
        }

        this._release();
        this._trigger('error', [{ type: mediaErrorType(type) }]);
    };

    P.stop = function (destroyPlayer) {
        var self = this;
        var stopInfo = this._options ? { src: this._src } : null;
        var wasStarting = !!this._pending;

        this._resolvePending();
        this._release();
        this._options = null;
        this._src = null;

        if (stopInfo) {
            if (wasStarting) {
                // After Jellyfin Web handled the resolved start: 'stopped' first would leave the item "playing"
                setTimeout(function () {
                    self._trigger('stopped', [stopInfo]);
                }, 0);
            } else {
                this._trigger('stopped', [stopInfo]);
            }
        }

        if (destroyPlayer) {
            this.destroy();
        }

        return Promise.resolve();
    };

    P.destroy = function () {
        this._release();
        this._options = null;
        this._src = null;

        // Jellyfin Web's video page makes the document transparent; its HTML5 player resets it in destroy()
        if (this._transparent) {
            this._transparent = false;
            T.tryCall('setBackdropTransparency', function () {
                if (window.Dashboard && window.Dashboard.setBackdropTransparency) {
                    window.Dashboard.setBackdropTransparency('none');
                } else if (T.web && T.web.appRouter && T.web.appRouter.setTransparency) {
                    T.web.appRouter.setTransparency('none');
                }
            });
        }

        var element = document.getElementById('tizenAvplayObject');
        if (element) {
            element.parentNode.removeChild(element);
        }
    };

    // Position

    P.currentTime = function (val) {
        if (val != null) {
            this._seek(Math.max(0, Math.round(val)));
            return;
        }

        return this._currentTime;
    };

    P._seek = function (ms) {
        this._currentTime = ms;

        if (!this._started) {
            this._seekAfterStart = ms;
            return;
        }

        if (this._seeking) {
            // AVPlay accepts no other call during a seek: keep the last target
            this._nextSeek = ms;
            return;
        }

        this._runSeek(function (done, failed) {
            avplay().seekTo(ms, done, failed);
        });
    };

    // Run a seek call(done, failed); then the next seek target or the calls that waited for it
    P._runSeek = function (call) {
        var self = this;
        var session = this._session;
        var finished = false;
        var timer;

        function done() {
            clearTimeout(timer);

            if (finished || session !== self._session) {
                return;
            }

            finished = true;
            self._seeking = false;

            if (self._nextSeek !== null) {
                var next = self._nextSeek;
                self._nextSeek = null;
                self._seek(next);
                return;
            }

            self._flushAfterSeek();
            self._renderSubtitles();
            self._trigger('timeupdate');
        }

        function failed(err) {
            console.warn('[AVPlay] seek failed', err);
            done();
        }

        this._seeking = true;
        // A seek without an answer must not block the player
        timer = setTimeout(function () {
            if (!finished) {
                failed('no answer');
            }
        }, T.avplay.timeouts.seek);

        try {
            call(done, failed);
        } catch (err) {
            failed(err);
        }
    };

    // Skip forward/back (remote, OSD): relative jumps of AVPlay. playbackManager calls these instead of seeking.
    P.fastForward = function (ms) {
        this._jump(Math.abs(ms || 0));
    };

    P.rewind = function (ms) {
        this._jump(-Math.abs(ms || 0));
    };

    P._jump = function (delta) {
        var self = this;

        if (!this._options || !delta) {
            return;
        }

        // A stream AVPlay can't seek in (progressive transcode): Jellyfin Web restarts it at the new position
        if (!this.seekable() && !/\.m3u8/i.test(this._src || '')) {
            var playbackManager = this._m.playbackManager;
            if (playbackManager && playbackManager.seekRelative) {
                playbackManager.seekRelative(delta * TICKS_PER_MS, this);
            }
            return;
        }

        var target = Math.max(0, this._currentTime + delta);

        if (this._duration) {
            target = Math.min(target, Math.max(0, this._duration - 1000));
        }

        var method = delta > 0 ? 'jumpForward' : 'jumpBackward';

        // Clamped at the start or the end, during a seek, before the start, without jumps: an absolute seek
        if (!this._started || this._seeking || target - this._currentTime !== delta || typeof avplay()[method] !== 'function') {
            this._seek(target);
            return;
        }

        this._currentTime = target;
        this._runSeek(function (done, failed) {
            avplay()[method](Math.abs(delta), done, function (err) {
                console.warn('[AVPlay] ' + method + ' failed, seeking', err);
                try {
                    avplay().seekTo(self._currentTime, done, failed);
                } catch (e) {
                    failed(e);
                }
            });
        });
    };

    P.duration = function () {
        return this._duration || null;
    };

    P.seekable = function () {
        if (!this._options || !this._duration) {
            return false;
        }

        if (this._options.playMethod !== 'Transcode') {
            return true;
        }

        // Music from the universal endpoint (always labelled Transcode): the server sends the file itself or HLS,
        // both seekable (the audio transcoding profile of Tizen is HLS)
        return !this._isVideo && /\/universal/i.test(this._src || '');
    };

    P.getBufferedRanges = function () {
        return [];
    };

    // Pause

    P.paused = function () {
        return this._paused;
    };

    P.pause = function () {
        this._paused = true;
        this._whenIdle(this._syncPause);
        T.emit('avplay:state', 'paused');
        this._trigger('pause');
    };

    P.unpause = function () {
        this._paused = false;
        this._whenIdle(this._syncPause);
        T.emit('avplay:state', 'playing');
        this._trigger('unpause');
    };

    P.resume = P.unpause;

    P.playPause = function () {
        if (this._paused) {
            this.unpause();
        } else {
            this.pause();
        }
    };

    // Audio tracks

    P.canSetAudioStreamIndex = function () {
        return !!this._options && this._options.playMethod !== 'Transcode';
    };

    P.setAudioStreamIndex = function (index) {
        this._audioIndex = index;

        if (this._started && this._options) {
            this._whenIdle(this._applyAudioTrack);
        }
    };

    // The AVPlay track of the Jellyfin audio stream _audioIndex: by order among the embedded streams; if AVPlay lists
    // another number of tracks (it may leave out tracks it can't decode), by language
    P._applyAudioTrack = function () {
        var index = this._audioIndex;
        var streams = streamsOfType(this._options && this._options.mediaSource, 'Audio', true);
        var stream = null;
        var order = -1;

        for (var i = 0; i < streams.length; i++) {
            if (streams[i].Index === index) {
                stream = streams[i];
                order = i;
            }
        }

        if (!stream) {
            if (index != null) {
                console.warn('[AVPlay] audio stream ' + index + ' is not in the file (external?): not switched');
            }
            return;
        }

        var tracks = avplayTracks('AUDIO');

        if (tracks.length < 2) {
            return;
        }

        var track = tracks.length === streams.length ? tracks[order] : trackByLanguage(tracks, streams, stream) || tracks[order];

        if (!track) {
            return;
        }

        console.log('[AVPlay] audio track ' + track.index);
        T.tryCall('avplay.setSelectTrack', function () {
            avplay().setSelectTrack('AUDIO', track.index);
        });
    };

    function trackLanguage(track) {
        var info = T.tryCall('track info', function () {
            return JSON.parse(track.extra_info || '{}');
        }, {}) || {};

        return String(info.language || info.track_lang || '').toLowerCase();
    }

    // The n-th track of the language of `stream`, where n is its rank among the streams of that language
    function trackByLanguage(tracks, streams, stream) {
        var language = String(stream.Language || '').toLowerCase();

        if (!language) {
            return null;
        }

        var rank = streams.filter(function (s) {
            return String(s.Language || '').toLowerCase() === language;
        }).indexOf(stream);

        var matching = tracks.filter(function (t) {
            var trackLang = trackLanguage(t);
            // AVPlay may report 2-letter codes
            return trackLang && (trackLang === language || language.indexOf(trackLang) === 0);
        });

        return matching[rank] || null;
    }

    // Subtitles

    P._subtitleStream = function (index) {
        if (index == null || index < 0 || !this._options) {
            return null;
        }

        var streams = streamsOfType(this._options.mediaSource, 'Subtitle', false);

        for (var i = 0; i < streams.length; i++) {
            if (streams[i].Index === index) {
                return streams[i];
            }
        }

        return null;
    };

    P._setSubtitleText = function (text, slot) {
        var element = document.querySelector(SUBTITLE_ELEMENTS[slot || 0]);

        if (element && element.textContent !== text) {
            element.textContent = text;
        }
    };

    P._clearSubtitles = function () {
        for (var slot = 0; slot < this._subtitles.length; slot++) {
            this._resetSubtitleTrack(slot);
        }
    };

    P._resetSubtitleTrack = function (slot) {
        var track = this._subtitles[slot];
        track.events = null;
        track.cursor = 0;
        track.ticks = 0;
        this._setSubtitleText('', slot);
    };

    // AVPlay doesn't draw subtitles itself: they are drawn from the server's text
    P._silenceAvplaySubtitles = function () {
        if (T.avplay.isAvailable() && this._started) {
            T.tryCall('avplay.setSilentSubtitle', function () {
                avplay().setSilentSubtitle(true);
            });
        }
    };

    // Whether a subtitle stream can be one of a pair (Jellyfin Web: External text, not ASS/SSA)
    P._pairable = function (stream) {
        var playbackManager = this._m.playbackManager;

        if (!stream) {
            return false;
        }

        if (playbackManager && playbackManager.trackHasSecondarySubtitleSupport) {
            return !!playbackManager.trackHasSecondarySubtitleSupport(stream, this);
        }

        return stream.DeliveryMethod === 'External' && !/^(ass|ssa)$/i.test(stream.Codec || '');
    };

    // The stream of a subtitle track, or null if it isn't shown (the secondary one only with a primary it pairs with)
    P._subtitleTrackStream = function (slot) {
        var stream = this._subtitleStream(this._subtitles[slot].index);

        if (slot === 1) {
            var primary = this._subtitleStream(this._subtitles[0].index);

            if (!stream || !primary || primary.Index === stream.Index || !this._pairable(primary) || !this._pairable(stream)) {
                return null;
            }
        }

        return stream && stream.DeliveryMethod === 'External' ? stream : null;
    };

    P._applySubtitles = function () {
        this._whenIdle(this._silenceAvplaySubtitles);
        this._loadSubtitles(0);
        this._loadSubtitles(1);
    };

    // Fetch the events of a subtitle track as JSON from the server (like Jellyfin Web does for TVs)
    P._loadSubtitles = function (slot) {
        var self = this;
        var session = this._session;
        var options = this._options;
        var track = this._subtitles[slot];

        this._resetSubtitleTrack(slot);

        var stream = options ? this._subtitleTrackStream(slot) : null;

        if (!stream) {
            return;
        }

        var playbackManager = this._m.playbackManager;
        var url = playbackManager.getSubtitleUrl(stream, options.item.ServerId).replace('.vtt', '.js');

        this._fetches++;
        this.isFetching = true;
        this._trigger('beginFetch');

        var xhr = new XMLHttpRequest();
        xhr.onload = xhr.onerror = function () {
            self._fetches = Math.max(0, self._fetches - 1);
            self.isFetching = self._fetches > 0;
            self._trigger('endFetch');

            if (session !== self._session || track.index !== stream.Index) {
                return;
            }

            var data = T.tryCall('subtitles', function () {
                return xhr.status === 200 ? JSON.parse(xhr.responseText) : null;
            }, null);

            if (data && data.TrackEvents) {
                console.log('[AVPlay] ' + data.TrackEvents.length + ' subtitle events' + (slot ? ' (secondary)' : ''));
                track.events = data.TrackEvents.slice().sort(function (a, b) {
                    return a.StartPositionTicks - b.StartPositionTicks;
                });
                track.cursor = 0;
                track.ticks = 0;
                self._renderSubtitles();
            } else {
                console.warn('[AVPlay] subtitles failed: HTTP ' + xhr.status);
            }
        };
        xhr.open('GET', url, true);
        xhr.send();
    };

    // Draw the subtitle events at the current time. Events are sorted by start and every event before the cursor has
    // ended, so a time update costs a few comparisons; going back in time (seek, offset) scans again from the start
    P._renderSubtitles = function () {
        // A positive offset shows subtitles earlier (like Jellyfin Web)
        var offsetTicks = (this._options && this._options.transcodingOffsetTicks) || 0;
        var ticks = this._currentTime * TICKS_PER_MS + offsetTicks + this._subtitleOffset * 1000 * TICKS_PER_MS;

        for (var slot = 0; slot < this._subtitles.length; slot++) {
            var track = this._subtitles[slot];
            var events = track.events;

            if (!events) {
                continue;
            }

            var i = ticks < track.ticks ? 0 : track.cursor;

            while (i < events.length && events[i].EndPositionTicks < ticks) {
                i++;
            }

            track.cursor = i;
            track.ticks = ticks;

            // The first event that hasn't ended: shown if it has started
            var event = events[i];
            this._setSubtitleText(event && event.StartPositionTicks <= ticks ? normalizeText(event.Text) : '', slot);
        }
    };

    P.setSubtitleStreamIndex = function (index) {
        this._subtitles[0].index = index == null ? -1 : index;

        if (this._started) {
            this._whenIdle(this._silenceAvplaySubtitles);
            this._loadSubtitles(0);
            // The secondary track depends on the primary one
            this._loadSubtitles(1);
        }
    };

    P.setSecondarySubtitleStreamIndex = function (index) {
        this._subtitles[1].index = index == null ? -1 : index;

        if (this._started) {
            this._loadSubtitles(1);
        }
    };

    P.getSubtitleOffset = function () {
        return this._subtitleOffset;
    };

    P.setSubtitleOffset = function (offset) {
        this._subtitleOffset = parseFloat(offset) || 0;
        this._renderSubtitles();
    };

    P.resetSubtitleOffset = function () {
        this._subtitleOffset = 0;
        this._showSubtitleOffset = false;
    };

    P.enableShowingSubtitleOffset = function () {
        this._showSubtitleOffset = true;
    };

    P.disableShowingSubtitleOffset = function () {
        this._showSubtitleOffset = false;
    };

    P.isShowingSubtitleOffsetEnabled = function () {
        return this._showSubtitleOffset;
    };

    // Picture

    P.getAspectRatio = function () {
        var appSettings = this._m.appSettings;
        var value = appSettings ? appSettings.aspectRatio() : null;
        return DISPLAY_METHODS[value] ? value : 'auto';
    };

    P.setAspectRatio = function (value) {
        if (!DISPLAY_METHODS[value]) {
            value = 'auto';
        }

        if (this._m.appSettings) {
            this._m.appSettings.aspectRatio(value);
        }

        if (this._options && this._isVideo) {
            this._whenIdle(function () {
                T.tryCall('avplay.setDisplayMethod', function () {
                    avplay().setDisplayMethod(DISPLAY_METHODS[value]);
                });
            });
        }
    };

    P.getSupportedAspectRatios = function () {
        var globalize = this._m.globalize;
        var translate = function (key, fallback) {
            return globalize ? globalize.translate(key) : fallback;
        };

        return [
            { name: translate('Auto', 'Auto'), id: 'auto' },
            { name: translate('AspectRatioFill', 'Fill'), id: 'fill' }
        ];
    };

    P.supports = function (feature) {
        return feature === 'SetAspectRatio' || feature === 'SecondarySubtitles';
    };

    P.setBrightness = function () {};

    P.getBrightness = function () {
        return 100;
    };

    P.getPlaybackRate = function () {
        return 1;
    };

    P.setPlaybackRate = function () {};

    P.getSupportedPlaybackRates = function () {
        return [{ name: '1x', id: 1 }];
    };

    P.togglePictureInPicture = function () {};
    P.toggleAirPlay = function () {};

    P.isPictureInPictureEnabled = function () {
        return false;
    };

    P.isAirPlayEnabled = function () {
        return false;
    };

    // Volume: the TV's (the remote's volume keys work anyway). Jellyfin Web asks for it on every time update: after a
    // refusal (no tv.audio privilege on some firmware) the TV isn't asked again, and each failure is logged once.

    var audioControlRefused = false;
    var audioControlWarned = {};

    function audiocontrol(method, arg) {
        if (audioControlRefused || typeof tizen === 'undefined' || !tizen.tvaudiocontrol) {
            return undefined;
        }

        try {
            return tizen.tvaudiocontrol[method](arg);
        } catch (err) {
            if (err && /Security/i.test(err.name || '')) {
                audioControlRefused = true;
            }

            if (!audioControlWarned[method]) {
                audioControlWarned[method] = true;
                console.warn('[AVPlay] tvaudiocontrol.' + method + ' failed', err);
            }

            return undefined;
        }
    }

    P.getVolume = function () {
        var volume = audiocontrol('getVolume');
        return typeof volume === 'number' ? volume : 100;
    };

    P.setVolume = function (value) {
        audiocontrol('setVolume', Math.max(0, Math.min(100, Math.round(value))));
        this._trigger('volumechange');
    };

    P.volumeUp = function () {
        audiocontrol('setVolumeUp');
        this._trigger('volumechange');
    };

    P.volumeDown = function () {
        audiocontrol('setVolumeDown');
        this._trigger('volumechange');
    };

    P.isMuted = function () {
        return audiocontrol('isMute') === true;
    };

    P.setMute = function (mute) {
        audiocontrol('setMute', !!mute);
        this._trigger('volumechange');
    };

    // Statistics (playback info)

    T.addTexts('en', {
        statsVideo: 'Video',
        statsAudio: 'Audio {0}',
        statsState: 'State',
        statsStatePlaying: 'playing',
        statsStatePaused: 'paused',
        statsStateBuffering: 'buffering {0}%',
        statsPosition: 'Position',
        statsSession: 'Playing for',
        statsLongest: 'Longest stop',
        statsSeconds: '{0} s',
        statsStops: 'Buffering stops',
        statsStopsNow: '{0} ({1} s in total, buffering now)',
        statsStopsAgo: '{0} ({1} s in total, last {2} s ago)',
        statsBitrate: 'Stream bitrate',
        statsNetwork: 'Network speed',
        statsMbps: '{0} Mbps'
    });
    T.addTexts('ru', {
        statsVideo: 'Видео',
        statsAudio: 'Аудио {0}',
        statsState: 'Состояние',
        statsStatePlaying: 'воспроизведение',
        statsStatePaused: 'пауза',
        statsStateBuffering: 'буферизация {0}%',
        statsPosition: 'Позиция',
        statsSession: 'Сеанс идёт',
        statsLongest: 'Самая долгая остановка',
        statsSeconds: '{0} с',
        statsStops: 'Остановки на буферизацию',
        statsStopsNow: '{0} (всего {1} с, идёт сейчас)',
        statsStopsAgo: '{0} (всего {1} с, последняя {2} с назад)',
        statsBitrate: 'Битрейт потока',
        statsNetwork: 'Скорость сети',
        statsMbps: '{0} Мбит/с'
    });

    function mbps(bitsPerSecond) {
        return T.t('statsMbps', (bitsPerSecond / 1e6).toFixed(1));
    }

    function seconds(ms) {
        return String(Math.round(ms / 1000));
    }

    // h:mm:ss
    function clock(ms) {
        var total = Math.max(0, Math.floor((ms || 0) / 1000));
        var minutes = Math.floor(total / 60) % 60;
        var secs = total % 60;
        return Math.floor(total / 3600) + ':' + (minutes < 10 ? '0' : '') + minutes + ':' + (secs < 10 ? '0' : '') + secs;
    }

    // Bits per second the player measures while streaming, or 0
    function networkSpeed() {
        return Number(T.tryCall('CURRENT_BANDWIDTH', function () {
            return avplay().getStreamingProperty('CURRENT_BANDWIDTH');
        }, null)) || 0;
    }

    function networkSpeedText() {
        var speed = networkSpeed();
        return speed > 0 ? ' (network ' + (speed / 1e6).toFixed(1) + ' Mbps)' : '';
    }

    P.getStats = function () {
        // Jellyfin Web's own first row names the player and the play method: not repeated here (the method of
        // streamInfo is "Transcode" also when only the audio is transcoded)
        var stats = [];

        avplayTracks('VIDEO').concat(avplayTracks('AUDIO')).forEach(function (track) {
            var info = T.tryCall('track info', function () {
                return JSON.parse(track.extra_info || '{}');
            }, {});

            // The values come from the file: the stats overlay inserts them as HTML
            if (track.type === 'VIDEO') {
                stats.push({ label: T.t('statsVideo'), value: T.escapeHtml((info.fourCC || '') + ' ' + (info.Width || '?') + 'x' + (info.Height || '?')) });
            } else {
                stats.push({ label: T.t('statsAudio', track.index), value: T.escapeHtml((info.fourCC || '') + ' ' + (info.channels || '?') + 'ch ' + (info.language || '')) });
            }
        });

        // Why the video stops to buffer: the bitrate of the stream against what the network delivers
        var stalls = this._stalls;

        if (stalls) {
            var now = Date.now();
            var state = stalls.since !== null ? T.t('statsStateBuffering', stalls.percent)
                : this._paused ? T.t('statsStatePaused') : T.t('statsStatePlaying');

            stats.push({ label: T.t('statsState'), value: state });
            stats.push({
                label: T.t('statsPosition'),
                value: clock(this._currentTime) + (this._duration ? ' / ' + clock(this._duration) : '')
            });
            stats.push({ label: T.t('statsSession'), value: clock(now - stalls.startedAt) });
            var total = stalls.totalMs + (stalls.since !== null ? now - stalls.since : 0);
            var text = String(stalls.count);

            if (stalls.count) {
                text = stalls.since !== null
                    ? T.t('statsStopsNow', stalls.count, seconds(total))
                    : T.t('statsStopsAgo', stalls.count, seconds(total), seconds(now - stalls.lastEnd));
            }

            stats.push({ label: T.t('statsStops'), value: text });

            if (stalls.lastEnd !== null) {
                stats.push({ label: T.t('statsLongest'), value: T.t('statsSeconds', seconds(stalls.longestMs)) });
            }

            if (stalls.bitrate) {
                stats.push({ label: T.t('statsBitrate'), value: mbps(stalls.bitrate) });
            }
        }

        // Not every TV reports it (a QE55Q77A with Tizen 6 doesn't): the row is left out then
        var bandwidth = networkSpeed();

        if (bandwidth > 0) {
            stats.push({ label: T.t('statsNetwork'), value: mbps(bandwidth) });
        }

        return Promise.resolve({ categories: [{ type: 'media', stats: stats }] });
    };

    // Multitasking: AVPlay is suspended while the app is hidden

    function suspend() {
        this._suspended = !!T.tryCall('avplay.suspend', function () {
            avplay().suspend();
            return true;
        }, false);
    }

    function restore() {
        if (this._suspended) {
            this._suspended = false;
            T.tryCall('avplay.restore', function () {
                avplay().restore();
            });
            // Stay paused until the user resumes
            this._syncPause();
        }
    }

    T.on('apphidden', function () {
        if (current && current._started && current._options) {
            current.pause();
            current._whenIdle(suspend);
        }
    });

    T.on('appvisible', function () {
        if (current) {
            current._whenIdle(restore);
        }
    });

    T.AvplayPlayer = AvplayPlayer;
})(window.JellyfinTizen);
