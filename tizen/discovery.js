/*
 * Server discovery. Jellyfin announces itself only over UDP (port 7359), which a web app can't use, so the network is
 * probed over HTTP(S) for GET /System/Info/Public:
 *   - subnets: the TV's (at most its /24), the subnets of servers found before and of saved servers (at most 4);
 *   - ports: 8096 (HTTP) and 8920 (HTTPS);
 *   - a host that answers but isn't Jellyfin is probed again with the base URL /jellyfin; redirects are followed.
 * The scan starts with the app and runs in the background; results are reused for a while.
 */
(function (T) {
    'use strict';

    var PROBE_TIMEOUT = 1500;
    var CONCURRENCY = 128; // stays below Chromium's 256 sockets per pool
    var MAX_AGE = 30 * 1000;
    var MAX_SUBNETS = 4;
    var ENDPOINTS = ['http://{host}:8096', 'https://{host}:8920'];
    var BASE_PATHS = ['/jellyfin'];
    var INFO_PATH = '/System/Info/Public';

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

    function isPrivate(value) {
        var a = Math.floor(value / 16777216);
        var b = Math.floor(value / 65536) % 256;
        return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
    }

    // Host addresses of a subnet (at most a /24), without `exclude`
    function subnetHosts(ip, mask, exclude) {
        var address = parseIPv4(ip);
        var netmask = parseIPv4(mask);

        if (address === null || address === 0) {
            return [];
        }

        if (netmask === null || netmask < 0xFFFFFF00) {
            netmask = 0xFFFFFF00;
        }

        var size = 0x100000000 - netmask;
        var network = address - (address % size);
        var hosts = [];

        for (var host = network + 1; host < network + size - 1; host++) {
            if (host !== exclude) {
                hosts.push(formatIPv4(host));
            }
        }

        return hosts;
    }

    // The IPv4 address and mask of the TV: Samsung Network API, else Tizen SystemInfo
    function getNetwork() {
        if (T.hasWebApi('network')) {
            var ip = T.tryCall('network.getIp', function () {
                return webapis.network.getIp();
            });
            var mask = T.tryCall('network.getSubnetMask', function () {
                return webapis.network.getSubnetMask();
            });

            if (parseIPv4(ip)) {
                return Promise.resolve({ ip: ip, mask: mask });
            }
        }

        return T.getPropertyValue('ETHERNET_NETWORK').then(function (ethernet) {
            if (ethernet && parseIPv4(ethernet.ipAddress)) {
                return { ip: ethernet.ipAddress, mask: ethernet.subnetMask };
            }

            return T.getPropertyValue('WIFI_NETWORK').then(function (wifi) {
                return wifi && parseIPv4(wifi.ipAddress) ? { ip: wifi.ipAddress, mask: wifi.subnetMask } : null;
            });
        });
    }

    // /24 prefixes ("192.168.2") of private IPv4 addresses in URLs
    function prefixOf(url) {
        var match = /^[a-z]+:\/\/(\d+\.\d+\.\d+\.\d+)(?::\d+)?/i.exec(String(url || ''));
        var value = match ? parseIPv4(match[1]) : null;
        return value !== null && isPrivate(value) ? match[1].split('.').slice(0, 3).join('.') : null;
    }

    function rememberedPrefixes() {
        var list = T.tryCall('remembered subnets', function () {
            return JSON.parse(T.settings.get('discoverySubnets', '[]'));
        }, []);
        return Array.isArray(list) ? list : [];
    }

    function rememberServer(server) {
        var prefix = prefixOf(server.Address);

        if (prefix) {
            var list = rememberedPrefixes().filter(function (p) {
                return p !== prefix;
            });
            list.unshift(prefix);
            T.settings.set('discoverySubnets', JSON.stringify(list.slice(0, MAX_SUBNETS)));
        }
    }

    // Prefixes of the servers saved by Jellyfin Web
    function savedServerPrefixes() {
        var credentials = T.tryCall('saved servers', function () {
            return JSON.parse(localStorage.getItem('jellyfin_credentials') || '{}');
        }, {}) || {};

        var prefixes = [];

        (credentials.Servers || []).forEach(function (server) {
            [server.ManualAddress, server.LocalAddress].forEach(function (address) {
                var prefix = prefixOf(address);
                if (prefix && prefixes.indexOf(prefix) === -1) {
                    prefixes.push(prefix);
                }
            });
        });

        return prefixes;
    }

    // All hosts to probe: the TV's subnet first, then remembered and saved subnets
    function targetHosts(network) {
        var hosts = [];
        var prefixes = [];
        var own = network ? parseIPv4(network.ip) : null;

        if (network) {
            hosts = subnetHosts(network.ip, network.mask, own);
            prefixes.push(network.ip.split('.').slice(0, 3).join('.'));
        }

        rememberedPrefixes().concat(savedServerPrefixes()).forEach(function (prefix) {
            if (prefixes.indexOf(prefix) === -1 && prefixes.length < MAX_SUBNETS) {
                prefixes.push(prefix);
                hosts = hosts.concat(subnetHosts(prefix + '.1', '255.255.255.0', own));
            }
        });

        return hosts;
    }

    // GET <base>/System/Info/Public. Resolves with { status, server } (status 0: no answer).
    function probe(base) {
        return new Promise(function (resolve) {
            var xhr = new XMLHttpRequest();

            xhr.timeout = PROBE_TIMEOUT;
            xhr.onload = function () {
                var info = null;

                try {
                    info = xhr.status === 200 ? JSON.parse(xhr.responseText) : null;
                } catch (err) {
                    info = null;
                }

                if (info && info.Id && /jellyfin/i.test(info.ProductName || '')) {
                    // A redirect (e.g. to the base URL) changes the address
                    var finalUrl = xhr.responseURL || '';
                    var index = finalUrl.toLowerCase().lastIndexOf(INFO_PATH.toLowerCase());
                    var address = index > 0 ? finalUrl.slice(0, index) : base;

                    resolve({
                        status: xhr.status,
                        server: { Id: info.Id, Name: info.ServerName || address, Address: address, Version: info.Version }
                    });
                } else {
                    resolve({ status: xhr.status, server: null });
                }
            };
            xhr.onerror = xhr.ontimeout = xhr.onabort = function () {
                resolve({ status: 0, server: null });
            };

            try {
                xhr.open('GET', base + INFO_PATH, true);
                xhr.send();
            } catch (err) {
                resolve({ status: 0, server: null });
            }
        });
    }

    var discovery = null;

    function scanNetwork() {
        var scan = {
            started: T.now(),
            servers: [],
            listeners: []
        };

        function notify() {
            scan.listeners.slice().forEach(function (listener) {
                T.tryCall('discovery listener', function () {
                    listener(scan);
                });
            });
        }

        function add(server) {
            for (var i = 0; i < scan.servers.length; i++) {
                if (scan.servers[i].Id === server.Id) {
                    return;
                }
            }

            console.log('[Tizen] Found server ' + server.Name + ' at ' + server.Address);
            scan.servers.push(server);
            rememberServer(server);
            notify();
        }

        // Probe the URLs with CONCURRENCY workers
        function run(bases, onResult) {
            var next = 0;

            function worker() {
                if (next >= bases.length) {
                    return Promise.resolve();
                }

                var base = bases[next++];

                return probe(base).then(function (result) {
                    onResult(base, result);
                    return worker();
                });
            }

            var workers = [];

            for (var i = 0; i < Math.min(CONCURRENCY, bases.length); i++) {
                workers.push(worker());
            }

            return Promise.all(workers);
        }

        scan.done = getNetwork().then(function (network) {
            var hosts = targetHosts(network);
            var bases = [];
            var retry = [];

            ENDPOINTS.forEach(function (endpoint) {
                hosts.forEach(function (host) {
                    bases.push(endpoint.replace('{host}', host));
                });
            });

            console.log('[Tizen] Searching for servers at ' + hosts.length + ' addresses' + (network ? ' near ' + network.ip : ''));

            return run(bases, function (base, result) {
                if (result.server) {
                    add(result.server);
                } else if (result.status > 0) {
                    // Something answers: maybe Jellyfin with a base URL
                    BASE_PATHS.forEach(function (path) {
                        retry.push(base + path);
                    });
                }
            }).then(function () {
                return run(retry, function (base, result) {
                    if (result.server) {
                        add(result.server);
                    }
                });
            });
        }).catch(function (err) {
            console.warn('[Tizen] Server search failed', err);
        }).then(function () {
            scan.finished = T.now();
            notify();
            return scan.servers;
        });

        return scan;
    }

    T.discovery = {
        // The current scan, or a new one if there is none or the last one is old
        get: function () {
            if (!discovery || (discovery.finished && T.now() - discovery.finished > MAX_AGE)) {
                discovery = scanNetwork();
            }

            return discovery;
        },

        // Servers found so far, waiting until the scan ends or `timeoutMs` passes since it started
        find: function (timeoutMs) {
            var scan = T.discovery.get();
            var wait = Math.max(0, (timeoutMs || 0) - (T.now() - scan.started));

            return new Promise(function (resolve) {
                var timer = setTimeout(done, wait);

                function done() {
                    clearTimeout(timer);
                    resolve(scan.servers.slice());
                }

                scan.done.then(done);
            });
        }
    };

    // Search early: jellyfin-web asks for servers on every start
    window.addEventListener('load', T.discovery.get);
})(window.JellyfinTizen);
