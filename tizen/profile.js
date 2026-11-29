/*
 * Device profile: what the TV can play, reported to the server.
 *
 * Jellyfin Web assumes some capabilities of every Tizen TV (AV1 on Tizen 5.5+, HDR, no resolution limit). The TV is
 * asked instead, and the profile is narrowed where it says no. Probing never adds formats: a wrong "no" only makes the
 * server transcode, a wrong "yes" breaks playback. The probe is trusted only if it reports H.264 and HEVC, which every
 * Samsung TV with Tizen supports.
 *
 * The profile of the AVPlay player (avplay.js) adds formats the native player supports and Jellyfin Web leaves out for
 * the HTML5 player of Tizen (FLAC), and asks the server for subtitles as text (they are drawn over the video).
 *
 * Audio: Jellyfin Web already lets the TV play AC3/E-AC3 (also Dolby Atmos in E-AC3) with up to 6 channels or as many
 * as the TV reports. It turns DTS off for every Tizen 4+ TV (2018-2022 models have no DTS); 2023+ TVs (Tizen 7+) that
 * report DTS get it back.
 *
 * Audio the TV can't play (DTS, TrueHD) is transcoded by the server to the first audio codec of the HLS profile.
 * Jellyfin Web puts AAC first; Samsung TVs fail on streams with video copied and audio transcoded to multichannel AAC
 * (endless buffering). Dolby Digital goes first instead: the TV plays it natively and passes 5.1 on to a soundbar.
 */
(function (T) {
    'use strict';

    var PROBES = {
        h264: ['video/mp4; codecs="avc1.640028"'],
        hevc: ['video/mp4; codecs="hvc1.1.6.L120.90"', 'video/mp4; codecs="hev1.1.6.L120.90"', 'video/mp4; codecs="hvc1.1.L120"'],
        hevc10: ['video/mp4; codecs="hvc1.2.4.L153.B0"', 'video/mp4; codecs="hev1.2.4.L153.B0"', 'video/mp4; codecs="hvc1.2.4.L153"'],
        av1: ['video/mp4; codecs="av01.0.08M.08"', 'video/mp4; codecs="av01.0.05M.08"'],
        vp9: ['video/webm; codecs="vp9"', 'video/mp4; codecs="vp09.00.40.08"'],
        ac3: ['audio/mp4; codecs="ac-3"'],
        eac3: ['audio/mp4; codecs="ec-3"'],
        opus: ['audio/webm; codecs="opus"', 'audio/mp4; codecs="opus"'],
        flac: ['audio/flac', 'audio/mp4; codecs="flac"'],
        dts: ['audio/mp4; codecs="dtsc"', 'video/mp4; codecs="dts-"']
    };

    var IMAGE_SUBTITLES = ['pgssub', 'pgs', 'dvdsub', 'dvbsub', 'vobsub', 'sub', 'xsub'];

    // Samsung TVs got DTS back with the 2023 models (Tizen 7)
    var DTS_TIZEN_VERSION = 7;

    // A setting of Jellyfin Web (scripts/settings/appSettings.js), or undefined before the web modules are known
    function appSetting(name) {
        var appSettings = T.web && T.web.appSettings;

        if (!appSettings) {
            return undefined;
        }

        if (typeof appSettings[name] === 'function') {
            return T.tryCall('appSettings.' + name, function () {
                return appSettings[name]();
            });
        }

        return typeof appSettings.get === 'function' ? T.tryCall('appSettings.get', function () {
            return appSettings.get(name);
        }) : undefined;
    }

    var probe = null;

    function canPlay(type) {
        var media = document.createElement('video');
        var byElement = T.tryCall('canPlayType', function () {
            return media.canPlayType ? media.canPlayType(type).replace(/no/, '') : '';
        }, '');

        if (byElement) {
            return true;
        }

        return !!T.tryCall('isTypeSupported', function () {
            return window.MediaSource && MediaSource.isTypeSupported ? MediaSource.isTypeSupported(type) : false;
        }, false);
    }

    function runProbe() {
        if (!probe) {
            var results = {};

            for (var codec in PROBES) {
                if (Object.prototype.hasOwnProperty.call(PROBES, codec)) {
                    results[codec] = PROBES[codec].some(canPlay);
                }
            }

            probe = {
                results: results,
                trusted: results.h264 && results.hevc
            };

            console.log('[Tizen] Codecs reported by the TV' + (probe.trusted ? '' : ' (not trusted: no H.264/HEVC)') + ': ' + JSON.stringify(results));
        }

        return probe;
    }

    function splitList(value) {
        return value ? String(value).split(',').filter(Boolean) : [];
    }

    // Remove a video codec from all profiles; drop direct play profiles that are left without codecs
    function removeVideoCodec(profile, codec) {
        profile.DirectPlayProfiles = (profile.DirectPlayProfiles || []).filter(function (p) {
            if (p.Type !== 'Video' || !p.VideoCodec) {
                return true;
            }

            var codecs = splitList(p.VideoCodec).filter(function (c) {
                return c !== codec;
            });

            p.VideoCodec = codecs.join(',');

            // An empty list means "any codec": drop the profile instead
            return codecs.length > 0;
        });

        (profile.TranscodingProfiles || []).forEach(function (p) {
            if (p.Type === 'Video' && p.VideoCodec) {
                var codecs = splitList(p.VideoCodec).filter(function (c) {
                    return c !== codec;
                });
                p.VideoCodec = (codecs.length ? codecs : ['h264']).join(',');
            }
        });

        profile.CodecProfiles = (profile.CodecProfiles || []).filter(function (p) {
            return p.Codec !== codec;
        });
    }

    // Audio codecs the server transcodes to, best first (only those Jellyfin Web already lists are moved)
    var TRANSCODING_AUDIO = ['ac3', 'eac3'];

    // Put Dolby Digital first in the audio codecs of the HLS video transcoding profiles
    function preferDolbyTranscoding(profile) {
        (profile.TranscodingProfiles || []).forEach(function (p) {
            if (p.Type !== 'Video' || String(p.Protocol).toLowerCase() !== 'hls' || !p.AudioCodec) {
                return;
            }

            var codecs = splitList(p.AudioCodec);
            var preferred = TRANSCODING_AUDIO.filter(function (c) {
                return codecs.indexOf(c) !== -1;
            });

            if (preferred.length) {
                p.AudioCodec = preferred.concat(codecs.filter(function (c) {
                    return preferred.indexOf(c) === -1;
                })).join(',');
            }
        });
    }

    function addAudioCodec(profile, codec, containers) {
        (profile.DirectPlayProfiles || []).forEach(function (p) {
            if (p.Type !== 'Video' || !p.AudioCodec) {
                return;
            }

            var matches = splitList(p.Container).some(function (c) {
                return containers.indexOf(c) !== -1;
            });
            var codecs = splitList(p.AudioCodec);

            if (matches && codecs.indexOf(codec) === -1) {
                codecs.push(codec);
                p.AudioCodec = codecs.join(',');
            }
        });
    }

    // Largest video the decoder handles: 8K and 4K panels decode their resolution (and the wider DCI frames, e.g.
    // 4096x2160 on a 3840x2160 panel), others at least 1080p
    function maxVideoSize() {
        var screen = T.device.screen();

        if (!screen) {
            return null;
        }

        var width = Math.max(screen.width, screen.height);
        var height = Math.min(screen.width, screen.height);

        if (width < 3840) {
            return { width: 1920, height: 1080 };
        }

        return { width: Math.max(width, height * 2048 / 1080), height: height };
    }

    T.profile = {
        // 'html' or 'avplay': the player asking for the profile (set by avplay.js around its request)
        target: null,

        probe: runProbe,

        // Options for the profile builder of Jellyfin Web
        options: function (target) {
            var options = {
                enableMkvProgressive: false,
                // AVPlay draws subtitles from text: ASS is delivered as text, PGS is burnt in
                enableSsaRender: target !== 'avplay'
            };

            if (target === 'avplay') {
                options.enablePgsRender = false;
            }

            // jellyfin-web assumes that every Tizen TV supports HDR
            if (T.device.supportsHdr() === false) {
                options.supportsHdr10 = false;
                options.supportsHlg = false;
            }

            // jellyfin-web turns DTS off on all Tizen 4+ TVs: 2023+ TVs that report it play it
            var result = runProbe();
            if (T.tizenVersion >= DTS_TIZEN_VERSION && result.trusted && result.results.dts) {
                options.supportsDts = true;
            }

            return options;
        },

        // Narrow the profile of Jellyfin Web to the TV (and adapt it for AVPlay)
        adjust: function (profile, target) {
            if (!profile) {
                return profile;
            }

            var result = runProbe();

            if (result.trusted) {
                ['av1', 'vp9'].forEach(function (codec) {
                    if (!result.results[codec]) {
                        removeVideoCodec(profile, codec);
                    }
                });
            }

            preferDolbyTranscoding(profile);

            var size = maxVideoSize();

            if (size) {
                profile.CodecProfiles = profile.CodecProfiles || [];
                profile.CodecProfiles.push({
                    Type: 'Video',
                    Conditions: [
                        { Condition: 'LessThanEqual', Property: 'Width', Value: String(size.width), IsRequired: false },
                        { Condition: 'LessThanEqual', Property: 'Height', Value: String(size.height), IsRequired: false }
                    ]
                });
            }

            if (target === 'avplay') {
                // The native player plays FLAC, unlike the HTML5 player of Tizen
                addAudioCodec(profile, 'flac', ['mkv', 'mp4', 'm4v', 'webm']);

                // Music: unless the user asked to always remux FLAC (Jellyfin Web then adds a transcoding profile)
                if (appSetting('alwaysRemuxFlac') !== true) {
                    (profile.DirectPlayProfiles || []).forEach(function (p) {
                        if (p.Type === 'Audio' && p.Container && splitList(p.Container).indexOf('flac') === -1 && splitList(p.Container).indexOf('mp3') !== -1) {
                            p.Container += ',flac';
                        }
                    });

                    if (!(profile.DirectPlayProfiles || []).some(function (p) {
                        return p.Type === 'Audio' && splitList(p.Container).indexOf('flac') !== -1;
                    })) {
                        profile.DirectPlayProfiles.push({ Container: 'flac', Type: 'Audio' });
                    }
                }

                // Subtitles are drawn from text: image subtitles are burnt in by the server
                var burnInAll = appSetting('subtitleburnin') === 'all' || !(profile.SubtitleProfiles || []).length;

                profile.SubtitleProfiles = (profile.SubtitleProfiles || []).filter(function (p) {
                    return p.Method !== 'External' || IMAGE_SUBTITLES.indexOf(String(p.Format).toLowerCase()) === -1;
                });

                // "Burn in subtitles: All" leaves the list empty: keep it so
                if (!burnInAll && !profile.SubtitleProfiles.some(function (p) {
                    return p.Format === 'vtt' && p.Method === 'External';
                })) {
                    profile.SubtitleProfiles.push({ Format: 'vtt', Method: 'External' });
                }
            }

            return profile;
        },

        // Text for the log and the client settings
        report: function () {
            var result = runProbe();
            var names = { h264: 'H.264', hevc: 'HEVC', hevc10: 'HEVC 10-bit', av1: 'AV1', vp9: 'VP9', ac3: 'AC3', eac3: 'E-AC3', opus: 'Opus', flac: 'FLAC', dts: 'DTS' };
            var parts = [];

            for (var codec in names) {
                if (Object.prototype.hasOwnProperty.call(names, codec)) {
                    parts.push(names[codec] + (result.results[codec] ? ' ✓' : ' ✗'));
                }
            }

            var size = maxVideoSize();

            return parts.join(', ') + (result.trusted ? '' : ' (probe not trusted)')
                + (size ? '; max ' + size.width + 'x' + size.height : '')
                + '; HDR: ' + T.device.supportsHdr();
        }
    };

    T.logs.addSection('Codecs', T.profile.report);
})(window.JellyfinTizen);
