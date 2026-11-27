// A fake Samsung TV for the adapter modules (tizen/): Tizen and Samsung APIs, AVPlay, network, Jellyfin Web modules
import fs from 'node:fs';
import { JSDOM, ResourceLoader } from 'jsdom';

const MODULES_DIR = new URL('../../tizen/', import.meta.url);
export const MODULES = JSON.parse(fs.readFileSync(new URL('modules.json', MODULES_DIR), 'utf8'));
export const SOURCES = Object.fromEntries(MODULES.map(m => [m, fs.readFileSync(new URL(m, MODULES_DIR), 'utf8')]));
const BUNDLE = MODULES.map(m => SOURCES[m]).join('\n;\n');

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Values from the jsdom window belong to another realm: compare plain copies
export const plain = v => JSON.parse(JSON.stringify(v));

// Jellyfin Web's Events (utils/events.ts)
function makeEvents() {
    const key = Symbol('listeners');
    return {
        on(obj, type, fn) {
            obj[key] = obj[key] || {};
            (obj[key][type] = obj[key][type] || []).push(fn);
        },
        off(obj, type, fn) {
            const list = obj[key]?.[type] || [];
            const i = list.indexOf(fn);
            if (i !== -1) list.splice(i, 1);
        },
        trigger(obj, type, args = []) {
            (obj[key]?.[type] || []).slice().forEach(fn => fn.apply(obj, [{ type }, ...args]));
        }
    };
}

// Samsung AVPlay: a state machine that records the calls. Like the real one, it refuses other calls during a seek and
// pause() outside PLAYING. Options: seekDelay, seekInIdleFails, seekInIdleSilent (never answers), prepareDelay,
// prepareFails, openThrows, duration, tracks, noJump (no jumpForward/jumpBackward)
function makeAvplay(opts, log) {
    let state = 'NONE';
    let listener = null;
    let seeking = false;
    const fail = name => { const e = new Error(name); e.name = name; return e; };
    // A call refused during a seek is recorded with 'refused'
    const idle = name => {
        if (seeking) {
            log.avplay.push([name, 'refused']);
            throw fail('InvalidStateError');
        }
    };
    const seek = (name, ms, ok, err) => {
        idle(name);
        log.avplay.push([name, ms, state]);
        if (state === 'IDLE' && opts.seekInIdleSilent) return;
        if (opts.seekInIdleFails && state === 'IDLE') return setTimeout(() => err(fail('PLAYER_ERROR_SEEK_FAILED')), 1);
        seeking = true;
        setTimeout(() => { seeking = false; ok?.(); }, opts.seekDelay ?? 1);
    };
    const av = {
        calls: log.avplay,
        get state() { return state; },
        get seeking() { return seeking; },
        fire(name, ...args) { listener?.[name]?.(...args); },
        tracks: opts.tracks || [],
        open(url) {
            log.avplay.push(['open', url]);
            if (opts.openThrows) throw fail('InvalidValuesError');
            if (state !== 'NONE' && state !== 'IDLE') throw fail('InvalidStateError');
            state = 'IDLE';
        },
        close() { log.avplay.push(['close']); state = 'NONE'; listener = null; seeking = false; },
        stop() { log.avplay.push(['stop']); if (state !== 'NONE') state = 'IDLE'; seeking = false; },
        setListener(l) { log.avplay.push(['setListener']); listener = l; },
        setDisplayRect(...rect) { log.avplay.push(['setDisplayRect', ...rect]); },
        setDisplayMethod(m) { idle('setDisplayMethod'); log.avplay.push(['setDisplayMethod', m]); },
        prepareAsync(ok, err) {
            log.avplay.push(['prepareAsync']);
            if (state !== 'IDLE' && state !== 'READY') throw fail('InvalidStateError');
            setTimeout(() => {
                if (opts.prepareFails) return err(fail(opts.prepareFails));
                state = 'READY';
                ok();
            }, opts.prepareDelay ?? 1);
        },
        play() {
            idle('play');
            log.avplay.push(['play']);
            if (!['READY', 'PLAYING', 'PAUSED'].includes(state)) throw fail('InvalidStateError');
            state = 'PLAYING';
        },
        pause() {
            idle('pause');
            log.avplay.push(['pause']);
            if (state !== 'PLAYING' && state !== 'PAUSED') throw fail('InvalidStateError');
            state = 'PAUSED';
        },
        seekTo(ms, ok, err) { seek('seekTo', ms, ok, err); },
        getDuration() { return opts.duration ?? 7200000; },
        getState() { return state; },
        getTotalTrackInfo() {
            idle('getTotalTrackInfo');
            if (state !== 'PLAYING' && state !== 'PAUSED') throw fail('InvalidStateError');
            return av.tracks;
        },
        setSelectTrack(type, index) { idle('setSelectTrack'); log.avplay.push(['setSelectTrack', type, index]); },
        setSilentSubtitle(on) { idle('setSilentSubtitle'); log.avplay.push(['setSilentSubtitle', on]); },
        setSubtitlePosition(ms) { log.avplay.push(['setSubtitlePosition', ms]); },
        suspend() { idle('suspend'); log.avplay.push(['suspend']); },
        restore() { log.avplay.push(['restore']); }
    };
    if (!opts.noJump) {
        av.jumpForward = (ms, ok, err) => seek('jumpForward', ms, ok, err);
        av.jumpBackward = (ms, ok, err) => seek('jumpBackward', ms, ok, err);
    }
    return av;
}

// Fake XMLHttpRequest. Answers: opts.answers[url], or for discovery probes of http://HOST:8096 opts.servers[HOST].
// An answer: object (JSON body, status 200) | { status, body, delay, redirect } | 'error' (refused, after `delay` or
// 1 ms) | 'timeout' | undefined (no answer, like a missing host).
// xhr.timeout is honoured like a browser does: without an answer, or with a delay of xhr.timeout or more, ontimeout
// fires after xhr.timeout ms. Without xhr.timeout an unanswered request fails after 1 ms (ontimeout or onerror).
// Window timers: w.close() stops the pending requests. log.timeline: { url, start, end, result } in ms since makeEnv.
function makeXhr(w, opts, log) {
    let inFlight = 0;
    const t0 = Date.now();
    return class {
        open(method, url) { this.method = method; this.url = url; this.readyState = 1; }
        abort() {
            if (!this.pending) return;
            w.clearTimeout(this.pending);
            this.finish('abort', this.onabort);
        }
        send(body) {
            const url = new URL(this.url);
            let answer = (opts.answers || {})[this.url];
            if (answer === undefined && url.protocol === 'http:' && url.port === '8096' && url.pathname === '/System/Info/Public') {
                answer = (opts.servers || {})[url.hostname];
            }
            log.requests.push(this.url);
            const entry = { url: this.url, start: Date.now() - t0 };
            log.timeline.push(entry);
            inFlight++;
            log.maxInFlight = Math.max(log.maxInFlight, inFlight);
            const timeout = this.timeout > 0 ? this.timeout : 0;
            const answered = answer !== undefined && answer !== 'timeout';
            const delay = (answered && answer.delay) || 1;
            const timesOut = timeout > 0 && (!answered || delay >= timeout);
            this.finish = (result, handler) => {
                this.pending = null;
                inFlight--;
                entry.end = Date.now() - t0;
                entry.result = result;
                this.readyState = 4;
                handler && handler.call(this);
            };
            this.pending = w.setTimeout(() => {
                if (timesOut) return this.finish('timeout', this.ontimeout);
                if (!answered) return this.finish('timeout', this.ontimeout || this.onerror);
                if (answer === 'error') return this.finish('error', this.onerror);
                const full = answer.status !== undefined || answer.body !== undefined || answer.redirect !== undefined;
                this.status = full ? (answer.status ?? 200) : 200;
                this.responseText = full ? (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? '')) : JSON.stringify(answer);
                this.responseURL = answer.redirect || this.url;
                this.finish(this.status, this.onload);
            }, timesOut ? timeout : delay);
        }
    };
}

// A <video> or <audio> element that behaves like Chromium's: play() and pause() change `paused` at once, the events
// are queued (they come later). Setting `src` runs the load algorithm: `paused` becomes true, abort and emptied are
// queued (an empty src also queues an error). An element removed from the document while playing is paused (pause
// queued). Events of an element outside the document don't reach the document. end(): the end of the media.
export function makeMedia(w, tag = 'video', { attach = true } = {}) {
    const m = w.document.createElement(tag);
    const s = { paused: true, ended: false, error: null, loaded: false };
    const queue = (...types) => w.setTimeout(() => types.forEach(type => m.dispatchEvent(new w.Event(type))), 0);
    Object.defineProperty(m, 'paused', { get: () => s.paused, configurable: true });
    Object.defineProperty(m, 'ended', { get: () => s.ended, configurable: true });
    Object.defineProperty(m, 'error', { get: () => s.error, configurable: true });
    Object.defineProperty(m, 'src', {
        configurable: true,
        get: () => m.getAttribute('src') || '',
        set: value => { m.setAttribute('src', value); m.load(); }
    });
    m.load = () => {
        if (s.loaded) queue('abort', 'emptied');
        s.paused = true;
        s.ended = false;
        s.error = null;
        s.loaded = !!m.getAttribute('src');
        if (m.getAttribute('src') === '') {
            s.error = { code: 4 };
            queue('error');
        }
    };
    m.play = () => {
        const wasPaused = s.paused;
        s.paused = false;
        s.ended = false;
        queue(...(wasPaused ? ['play', 'playing'] : ['playing']));
        return w.Promise.resolve();
    };
    m.pause = () => {
        if (s.paused) return;
        s.paused = true;
        queue('timeupdate', 'pause');
    };
    m.end = () => {
        s.paused = true;
        s.ended = true;
        queue('timeupdate', 'pause', 'ended');
    };
    new w.MutationObserver(() => {
        // w.document is gone after w.close()
        if (!s.paused && w.document && !w.document.documentElement.contains(m)) m.pause();
    }).observe(w.document, { childList: true, subtree: true });
    if (attach) w.document.body.appendChild(m);
    return m;
}

// Jellyfin Web's htmlVideoPlayer.stop(true): pause(), resetSrc() (onEndedInternal), then destroy(): resetSrc() again
// and the element is removed at once. Its pause, abort and emptied events come after the removal.
export function stopLikeJellyfin(m) {
    const resetSrc = () => { m.src = ''; m.innerHTML = ''; m.removeAttribute('src'); };
    m.pause();
    resetSrc();
    resetSrc();
    m.parentNode.removeChild(m);
}

export function makeEnv(opts = {}) {
    const dom = new JSDOM('<!doctype html><html class="layout-tv"><head></head><body></body></html>', {
        runScripts: 'outside-only',
        url: 'http://localhost/www/index.html#/home',
        resources: new ResourceLoader({
            userAgent: opts.userAgent || 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36'
        })
    });
    const w = dom.window;
    const log = {
        registered: [], batch: null, unregistered: [], screensaver: [], launched: [], reloads: 0, properties: [],
        requests: [], timeline: [], maxInFlight: 0, avplay: [], commands: [], seeks: [], toasts: [], loading: [], uploads: []
    };

    for (const [key, value] of Object.entries(opts.localStorage || {})) w.localStorage.setItem(key, value);

    Object.defineProperty(w, 'innerWidth', { value: opts.innerWidth || 1920, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: opts.innerHeight || 1080, configurable: true });
    w.console = { log() {}, warn() {}, debug() {}, info() {}, error() {} };

    const supported = opts.supportedKeys || ['MediaPlay', 'MediaPause', 'MediaStop', 'MediaTrackPrevious', 'MediaTrackNext',
        'MediaRewind', 'MediaFastForward', 'MediaPlayPause', 'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue',
        'ChannelUp', 'ChannelDown', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

    w.tizen = {
        application: {
            getCurrentApplication: () => ({ appInfo: { version: '12.4.700' }, exit() { if (opts.exitThrows) throw new Error('exit'); log.exited = true; } }),
            launchAppControl: (ctrl) => {
                if (opts.launchThrows) throw new Error('NotFoundError');
                log.launched.push(ctrl);
            }
        },
        ApplicationControl: function (op, uri) { this.operation = op; this.uri = uri; },
        systeminfo: {
            getPropertyValue: (prop, ok, err) => {
                log.properties.push(prop);
                if (opts.getPropertyValue) return opts.getPropertyValue(prop, ok, err);
                if (prop === 'PANEL') setTimeout(() => ok(opts.panel || { panelWidth: 3840, panelHeight: 2160 }), 1);
                else if (prop === 'DISPLAY') setTimeout(() => ok({ resolutionWidth: 1920, resolutionHeight: 1080 }), 1);
                else setTimeout(() => err(new Error('NotSupportedError')), 1);
            }
        },
        tvinputdevice: {
            getSupportedKeys: () => supported.map((name, i) => ({ name, code: 1000 + i })),
            registerKey: name => {
                if (!supported.includes(name)) throw new Error('InvalidValuesError');
                log.registered.push(name);
            },
            registerKeyBatch: opts.noBatch ? undefined : (names, ok, err) => {
                log.batch = names.slice();
                if (opts.batchFails) err(new Error('InvalidValuesError'));
            },
            unregisterKey: name => { log.unregistered.push(name); }
        },
        tvaudiocontrol: {
            getVolume: () => 25,
            isMute: () => false
        }
    };

    if (opts.webapis !== false) {
        w.webapis = {
            productinfo: {
                getRealModel: () => 'QE65S95D',
                getModel: () => 'S95D',
                getModelCode: () => '24_PONTUSM_OLED',
                getFirmware: () => 'T-PTMDEUC-1234.5',
                isUdPanelSupported: () => true,
                is8KPanelSupported: () => false,
                isOledPanelSupported: () => !!opts.oled
            },
            avinfo: { isHdrTvSupport: () => opts.hdr !== undefined ? opts.hdr : true },
            appcommon: {
                AppCommonScreenSaverState: { SCREEN_SAVER_OFF: 0, SCREEN_SAVER_ON: 1 },
                setScreenSaver: state => { log.screensaver.push(state); }
            }
        };

        Object.assign(w.webapis.productinfo, opts.productinfo || {});
        if (opts.noAppcommon) delete w.webapis.appcommon;
        if (opts.network) {
            w.webapis.network = {
                getIp: () => { if (opts.network.throws) throw new Error('SecurityError'); return opts.network.ip; },
                getSubnetMask: () => opts.network.mask
            };
        }
        if (opts.avplay !== false) w.webapis.avplay = makeAvplay(opts.avplayOptions || {}, log);
    }

    // Codecs the TV reports: opts.codecs = list of substrings of supported types (e.g. ['avc1', 'hvc1'])
    if (opts.codecs) {
        w.HTMLMediaElement.prototype.canPlayType = type => (opts.codecs.some(c => type.includes(c)) ? 'probably' : '');
    }

    w.XMLHttpRequest = makeXhr(w, opts, log);

    w.eval(BUNDLE);

    const T = w.JellyfinTizen;
    T.reloadPage = () => { log.reloads++; };

    return { w, log, T, av: w.webapis?.avplay };
}

// Jellyfin Web modules given to plugins (pluginManager), with the AVPlay player created like Jellyfin Web does
export async function makeWeb(env, opts = {}) {
    const { w, log } = env;
    const events = makeEvents();
    let aspectRatio = opts.aspectRatio || 'auto';
    const playbackManager = {
        isPlayingVideo: () => !!opts.playingVideo?.(),
        seekPercent: percent => log.seeks.push(percent),
        seekRelative: (ticks, player) => log.seeks.push(['relative', ticks, player?.id]),
        getSubtitleUrl: (stream) => 'http://server:8096' + stream.DeliveryUrl
    };
    // Jellyfin Web's window.Dashboard (utils/dashboard.js): the backdrop transparency of the video page
    log.transparency = [];
    w.Dashboard = { setBackdropTransparency: level => log.transparency.push(level) };
    const settings = { ...(opts.appSettings || {}) };
    const web = {
        events,
        playbackManager,
        inputManager: { handleCommand: cmd => log.commands.push(cmd) },
        appRouter: { showVideoOsd: () => { log.osd = (log.osd || 0) + 1; return Promise.resolve(); } },
        loading: { show: () => log.loading.push('show'), hide: () => log.loading.push('hide') },
        appSettings: {
            aspectRatio: v => (v === undefined ? aspectRatio : (aspectRatio = v)),
            alwaysRemuxFlac: () => settings.alwaysRemuxFlac === true,
            get: name => settings[name]
        },
        globalize: { translate: k => k },
        toast: t => log.toasts.push(t),
        appHost: {
            // Like Jellyfin Web's appHost.getDeviceProfile: calls NativeShell synchronously inside the promise
            getDeviceProfile: () => new w.Promise(resolve => resolve(w.NativeShell.AppHost.getDeviceProfile(opts.profileBuilder || (o => ({ options: o })))))
        }
    };
    const Player = await w.TizenAvplayPlayer();
    const player = new Player(web);
    return { web, player, events };
}
