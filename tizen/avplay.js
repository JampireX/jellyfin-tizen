/*
 * Video and audio player on Samsung AVPlay (webapis.avplay), a Jellyfin Web player plugin.
 *
 * AVPlay is the native player of the TV: it plays formats the HTML5 player of some TVs doesn't (e.g. 2025 TVs with
 * Tizen 9 after firmware updates, FLAC, MKV). It's used according to the client setting "Video player":
 * Auto (Tizen 9+), AVPlay or HTML5. Theme videos (not fullscreen) stay on the HTML5 player.
 *
 * The video is drawn by the TV on a plane below the web page: the page is transparent during playback. Subtitles are
 * drawn over it from text: the server delivers them as JSON (image subtitles are burnt in, see profile.js); subtitles
 * embedded in a direct-played file come from AVPlay (onsubtitlechange).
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
        }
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
            document.body.appendChild(element);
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
        this._subtitleIndex = -1;
        this._subtitleEvents = null;
        this._subtitleEmbedded = false;
        this._subtitleTimer = null;
        this._subtitleOffset = 0;
        this._showSubtitleOffset = false;
        this._audioIndex = null;
        this._seeking = false;
        this._nextSeek = null;
        this._seekAfterStart = null;
        this._pending = null;
        this._suspended = false;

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

    P._container = function () {
        return document.querySelector('.' + CONTAINER_CLASS);
    };

    P._createContainer = function (onTop) {
        T.addStyle('tizenAvplayStyle', CSS);

        var container = this._container();

        if (!container) {
            container = document.createElement('div');
            container.className = CONTAINER_CLASS;
            container.innerHTML = '<div class="tizenAvplaySubtitles"><div class="tizenAvplaySubtitlesText"></div></div>';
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
                console.debug('[AVPlay] buffering');
            },
            onbufferingprogress: function () {},
            onbufferingcomplete: function () {
                console.debug('[AVPlay] buffering complete');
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
            onsubtitlechange: function (duration, text, type) {
                if (active() && self._subtitleEmbedded && String(type) !== '1') {
                    self._showEmbeddedSubtitle(text, parseInt(duration, 10) || 0);
                }
            },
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

        // A new stream of the same item (seek in a transcode, other audio track): close the previous one
        this._closeAvplay();
        this._clearSubtitles();
        this._resolvePending();

        this._options = options;
        this._src = options.url;
        this._isVideo = isVideo;
        this._started = false;
        this._paused = false;
        this._currentTime = Math.floor((options.playerStartPositionTicks || 0) / TICKS_PER_MS);
        this._duration = mediaSource.RunTimeTicks ? Math.floor(mediaSource.RunTimeTicks / TICKS_PER_MS) : null;
        this._seekAfterStart = null;
        this._audioIndex = options.playMethod === 'Transcode' ? null : mediaSource.DefaultAudioStreamIndex;

        var subtitle = this._subtitleStream(mediaSource.DefaultSubtitleStreamIndex);
        this._subtitleIndex = subtitle && subtitle.DeliveryMethod !== 'Encode' ? subtitle.Index : -1;

        if (options.resetSubtitleOffset !== false) {
            this.resetSubtitleOffset();
        }

        ensureObject();

        if (isVideo) {
            this._createContainer(options.fullscreen);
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

            function prepare() {
                if (session !== self._session) {
                    return;
                }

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
                            player.play();
                        } catch (err) {
                            self._failStart(session, err);
                            return;
                        }

                        self._onStarted(session);
                    }, function (err) {
                        self._failStart(session, err);
                    });
                } catch (err) {
                    self._failStart(session, err);
                }
            }

            var start = self._currentTime;

            if (start > 0) {
                // The start position is set before prepare; if the TV refuses, seek after the start
                try {
                    player.seekTo(start, prepare, function (err) {
                        console.warn('[AVPlay] seek before start failed', err);
                        self._seekAfterStart = start;
                        prepare();
                    });
                } catch (err) {
                    console.warn('[AVPlay] seek before start failed', err);
                    self._seekAfterStart = start;
                    prepare();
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

    P._onStarted = function (session) {
        var self = this;
        var options = this._options;
        var pending = this._pending;

        this._pending = null;
        this._started = true;
        this._loading(false);
        T.emit('avplay:state', 'playing');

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

            if (self._seekAfterStart) {
                self.currentTime(self._seekAfterStart);
                self._seekAfterStart = null;
            }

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

        this._trigger('playing');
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
        var stopInfo = this._options ? { src: this._src } : null;

        this._resolvePending();
        this._release();
        this._options = null;
        this._src = null;

        if (stopInfo) {
            this._trigger('stopped', [stopInfo]);
        }

        if (destroyPlayer) {
            this.destroy();
        }

        return Promise.resolve();
    };

    P.destroy = function () {
        this._release();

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
        var self = this;
        var session = this._session;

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

        this._seeking = true;

        function done() {
            if (session !== self._session) {
                return;
            }

            self._seeking = false;

            if (self._nextSeek !== null) {
                var next = self._nextSeek;
                self._nextSeek = null;
                self._seek(next);
                return;
            }

            self._renderSubtitles();
            self._trigger('timeupdate');
        }

        try {
            avplay().seekTo(ms, done, function (err) {
                console.warn('[AVPlay] seek failed', err);
                done();
            });
        } catch (err) {
            console.warn('[AVPlay] seek failed', err);
            done();
        }
    };

    P.duration = function () {
        return this._duration || null;
    };

    P.seekable = function () {
        return !!this._options && this._options.playMethod !== 'Transcode' && !!this._duration;
    };

    P.getBufferedRanges = function () {
        return [];
    };

    // Pause

    P.paused = function () {
        return this._paused;
    };

    P.pause = function () {
        if (getState() === 'PLAYING') {
            T.tryCall('avplay.pause', function () {
                avplay().pause();
            });
        }

        this._paused = true;
        T.emit('avplay:state', 'paused');
        this._trigger('pause');
    };

    P.unpause = function () {
        var state = getState();

        if (state === 'PAUSED' || state === 'READY') {
            T.tryCall('avplay.play', function () {
                avplay().play();
            });
        }

        this._paused = false;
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

        if (!this._started || !this._options) {
            return;
        }

        var streams = streamsOfType(this._options.mediaSource, 'Audio', true);
        var order = -1;

        for (var i = 0; i < streams.length; i++) {
            if (streams[i].Index === index) {
                order = i;
            }
        }

        var tracks = avplayTracks('AUDIO');

        if (order === -1 || tracks.length < 2 || !tracks[order]) {
            return;
        }

        console.log('[AVPlay] audio track ' + tracks[order].index);
        T.tryCall('avplay.setSelectTrack', function () {
            avplay().setSelectTrack('AUDIO', tracks[order].index);
        });
    };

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

    P._subtitleElement = function () {
        return document.querySelector('.tizenAvplaySubtitlesText');
    };

    P._setSubtitleText = function (text) {
        var element = this._subtitleElement();

        if (element && element.textContent !== text) {
            element.textContent = text;
        }
    };

    P._clearSubtitles = function () {
        this._subtitleEvents = null;
        this._subtitleEmbedded = false;
        clearTimeout(this._subtitleTimer);
        this._setSubtitleText('');
    };

    P._applySubtitles = function () {
        var self = this;
        var session = this._session;
        var options = this._options;

        this._clearSubtitles();

        if (T.avplay.isAvailable() && this._started) {
            T.tryCall('avplay.setSilentSubtitle', function () {
                avplay().setSilentSubtitle(true);
            });
        }

        var stream = this._subtitleStream(this._subtitleIndex);

        if (!stream || !options) {
            return;
        }

        if (stream.DeliveryMethod === 'External') {
            var playbackManager = this._m.playbackManager;
            var url = playbackManager.getSubtitleUrl(stream, options.item.ServerId).replace('.vtt', '.js');

            this.isFetching = true;
            this._trigger('beginFetch');

            var xhr = new XMLHttpRequest();
            xhr.onload = xhr.onerror = function () {
                self.isFetching = false;
                self._trigger('endFetch');

                if (session !== self._session || self._subtitleIndex !== stream.Index) {
                    return;
                }

                var data = T.tryCall('subtitles', function () {
                    return xhr.status === 200 ? JSON.parse(xhr.responseText) : null;
                }, null);

                if (data && data.TrackEvents) {
                    console.log('[AVPlay] ' + data.TrackEvents.length + ' subtitle events');
                    self._subtitleEvents = data.TrackEvents;
                    self._renderSubtitles();
                } else {
                    console.warn('[AVPlay] subtitles failed: HTTP ' + xhr.status);
                }
            };
            xhr.open('GET', url, true);
            xhr.send();
        } else if (stream.DeliveryMethod === 'Embed' && options.playMethod !== 'Transcode') {
            var streams = streamsOfType(options.mediaSource, 'Subtitle', true);
            var tracks = avplayTracks('TEXT');
            var order = streams.indexOf(stream);

            if (order !== -1 && tracks[order]) {
                this._subtitleEmbedded = true;
                T.tryCall('avplay subtitles', function () {
                    avplay().setSelectTrack('TEXT', tracks[order].index);
                    avplay().setSilentSubtitle(false);
                });
            }
        }
    };

    P._renderSubtitles = function () {
        var events = this._subtitleEvents;

        if (!events) {
            return;
        }

        // A positive offset shows subtitles earlier (like Jellyfin Web)
        var offsetTicks = (this._options && this._options.transcodingOffsetTicks) || 0;
        var ticks = this._currentTime * TICKS_PER_MS + offsetTicks + this._subtitleOffset * 1000 * TICKS_PER_MS;
        var text = '';

        for (var i = 0; i < events.length; i++) {
            if (events[i].StartPositionTicks <= ticks && events[i].EndPositionTicks >= ticks) {
                text = normalizeText(events[i].Text);
                break;
            }
        }

        this._setSubtitleText(text);
    };

    P._showEmbeddedSubtitle = function (text, duration) {
        var self = this;

        clearTimeout(this._subtitleTimer);
        this._setSubtitleText(normalizeText(text));

        if (duration > 0) {
            this._subtitleTimer = setTimeout(function () {
                self._setSubtitleText('');
            }, duration);
        }
    };

    P.setSubtitleStreamIndex = function (index) {
        this._subtitleIndex = index == null ? -1 : index;

        if (this._started) {
            this._applySubtitles();
        }
    };

    P.setSecondarySubtitleStreamIndex = function () {};

    P.getSubtitleOffset = function () {
        return this._subtitleOffset;
    };

    P.setSubtitleOffset = function (offset) {
        var self = this;
        this._subtitleOffset = parseFloat(offset) || 0;

        if (this._subtitleEmbedded) {
            T.tryCall('avplay.setSubtitlePosition', function () {
                // AVPlay takes a delay: a positive offset of Jellyfin Web shows subtitles earlier
                avplay().setSubtitlePosition(Math.round(-self._subtitleOffset * 1000));
            });
        }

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
            T.tryCall('avplay.setDisplayMethod', function () {
                avplay().setDisplayMethod(DISPLAY_METHODS[value]);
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
        return feature === 'SetAspectRatio';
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

    // Volume: the TV's (the remote's volume keys work anyway)

    function audiocontrol(method, arg) {
        return T.tryCall('tvaudiocontrol.' + method, function () {
            return tizen.tvaudiocontrol[method](arg);
        });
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

    P.getStats = function () {
        var stats = [{ label: 'Player', value: 'AVPlay' }];
        var options = this._options;

        if (options) {
            stats.push({ label: 'Play method', value: options.playMethod });
        }

        avplayTracks('VIDEO').concat(avplayTracks('AUDIO')).forEach(function (track) {
            var info = T.tryCall('track info', function () {
                return JSON.parse(track.extra_info || '{}');
            }, {});

            if (track.type === 'VIDEO') {
                stats.push({ label: 'Video', value: (info.fourCC || '') + ' ' + (info.Width || '?') + 'x' + (info.Height || '?') });
            } else {
                stats.push({ label: 'Audio ' + track.index, value: (info.fourCC || '') + ' ' + (info.channels || '?') + 'ch ' + (info.language || '') });
            }
        });

        return Promise.resolve({ categories: [{ type: 'media', stats: stats }] });
    };

    // Multitasking: AVPlay is suspended while the app is hidden

    T.on('apphidden', function () {
        if (current && current._started && current._options) {
            current.pause();
            current._suspended = !!T.tryCall('avplay.suspend', function () {
                avplay().suspend();
                return true;
            }, false);
        }
    });

    T.on('appvisible', function () {
        if (current && current._suspended) {
            current._suspended = false;
            T.tryCall('avplay.restore', function () {
                avplay().restore();
            });

            // Stay paused until the user resumes
            if (getState() === 'PLAYING') {
                T.tryCall('avplay.pause', function () {
                    avplay().pause();
                });
            }
        }
    });

    T.AvplayPlayer = AvplayPlayer;
})(window.JellyfinTizen);
