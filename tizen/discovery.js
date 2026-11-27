/*
 * Server discovery. Jellyfin announces itself only over UDP (port 7359), which a web app can't use, so the network is
 * probed over HTTP(S) for GET /System/Info/Public:
 *   - first the exact addresses of known servers (saved by Jellyfin Web, found before);
 *   - then the subnets: the TV's (at most its /24), the subnets of servers found before and of saved servers (at most
 *     4). In the TV's subnet .1, .254 and the TV's neighbours come first; the other hosts are spread over the subnet
 *     (.128, .64, .192, ...), so that the whole subnet is covered early;
 *   - ports: 8096 (HTTP) on all hosts, then 8920 (HTTPS);
 *   - a host that answers but isn't Jellyfin is probed again with the base URL /jellyfin; redirects are followed.
 * The network is scanned only when it's needed: on the first start (no saved server) and on the Add Server and Select
 * Server pages. With a saved server Jellyfin Web's search on every start answers at once. Results are reused for a
 * while.
 */
(function (T) {
    'use strict';

    var MAX_AGE = 30 * 1000;
    var MAX_SUBNETS = 4;
    var MAX_ADDRESSES = 8; // remembered addresses of found servers
    var NEIGHBOURS = 4; // on each side of the TV
    var ENDPOINTS = ['http://{host}:8096', 'https://{host}:8920'];
    var BASE_PATHS = ['/jellyfin'];
    var INFO_PATH = '/System/Info/Public';
    var SERVER_PAGES = /^#!?\/(addserver|selectserver)(?:[?/.]|$)/i;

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

    // The bits of a byte in reverse order: hosts 1, 2, 3, 4 ... are probed as .128, .64, .192, .32 ...
    function reverseByte(value) {
        var result = 0;

        for (var i = 0; i < 8; i++) {
            result = result * 2 + (Math.floor(value / Math.pow(2, i)) % 2);
        }

        return result;
    }

    // Host addresses of a subnet (at most a /24), without `exclude`, in probe order: `first` (if in the subnet), then
    // spread over the subnet
    function subnetHosts(ip, mask, exclude, first) {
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

        function rank(host) {
            var index = (first || []).indexOf(host);
            return index !== -1 ? index - 1000 : reverseByte(host % 256);
        }

        for (var host = network + 1; host < network + size - 1; host++) {
            if (host !== exclude) {
                hosts.push(host);
            }
        }

        return hosts.sort(function (a, b) {
            return rank(a) - rank(b);
        }).map(formatIPv4);
    }

    // The likely addresses of a server in the TV's subnet: the gateway-ish .1 and .254, then the TV's neighbours
    function likelyHosts(ip) {
        var own = parseIPv4(ip);
        var network = own - (own % 256);
        var hosts = [network + 1, network + 254];

        for (var i = 1; i <= NEIGHBOURS; i++) {
            hosts.push(own - i, own + i);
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

    // The base URL of an address on a private IPv4 host ("http://192.168.2.10:8096/jellyfin"), or null
    function privateBase(url) {
        var match = /^(https?):\/\/(\d+\.\d+\.\d+\.\d+)(:\d+)?(\/[^?#]*)?/i.exec(String(url || ''));
        var value = match ? parseIPv4(match[2]) : null;

        if (value === null || !isPrivate(value)) {
            return null;
        }

        return match[1].toLowerCase() + '://' + match[2] + (match[3] || '') + (match[4] || '').replace(/\/+$/, '');
    }

    // /24 prefixes ("192.168.2") of private IPv4 addresses in URLs
    function prefixOf(url) {
        var base = privateBase(url);
        return base ? /\/\/(\d+\.\d+\.\d+)\./.exec(base)[1] : null;
    }

    function rememberedList(name) {
        var list = T.tryCall('remembered ' + name, function () {
            return JSON.parse(T.settings.get(name, '[]'));
        }, []);
        return Array.isArray(list) ? list : [];
    }

    function remember(name, value, max) {
        var list = rememberedList(name).filter(function (item) {
            return item !== value;
        });
        list.unshift(value);
        T.settings.set(name, JSON.stringify(list.slice(0, max)));
    }

    function rememberServer(server) {
        var prefix = prefixOf(server.Address);

        if (prefix) {
            remember('discoverySubnets', prefix, MAX_SUBNETS);
            remember('discoveryAddresses', privateBase(server.Address), MAX_ADDRESSES);
        }
    }

    // Servers saved by Jellyfin Web
    function savedServers() {
        var credentials = T.tryCall('saved servers', function () {
            return JSON.parse(localStorage.getItem('jellyfin_credentials') || '{}');
        }, {}) || {};

        return Array.isArray(credentials.Servers) ? credentials.Servers : [];
    }

    function savedAddresses() {
        var addresses = [];

        savedServers().forEach(function (server) {
            addresses.push(server.ManualAddress, server.LocalAddress);
        });

        return addresses;
    }

    function unique(list) {
        return list.filter(function (item, index) {
            return item && list.indexOf(item) === index;
        });
    }

    // Subnets to probe: the TV's first, then remembered and saved ones
    function targetPrefixes(network) {
        var prefixes = network ? [network.ip.split('.').slice(0, 3).join('.')] : [];

        return unique(prefixes.concat(rememberedList('discoverySubnets'), savedAddresses().map(prefixOf))).slice(0, MAX_SUBNETS);
    }

    // All hosts to probe, in order
    function targetHosts(network) {
        var hosts = [];
        var own = network ? parseIPv4(network.ip) : null;

        targetPrefixes(network).forEach(function (prefix, index) {
            hosts = hosts.concat(network && index === 0
                ? subnetHosts(network.ip, network.mask, own, likelyHosts(network.ip))
                : subnetHosts(prefix + '.1', '255.255.255.0', own));
        });

        return hosts;
    }

    // GET <base>/System/Info/Public. Resolves with { status, server } (status 0: no answer).
    function probe(base) {
        return new Promise(function (resolve) {
            var xhr = new XMLHttpRequest();

            xhr.timeout = T.discovery.probeTimeout;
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

    function scanNetwork(previous) {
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

        // Probe the queue with a few workers; a host that answers but isn't Jellyfin is probed with the base paths next
        function run(queue) {
            var next = 0;
            var queued = {};

            queue = queue.filter(function (base) {
                return !queued[base] && (queued[base] = true);
            });

            function worker() {
                if (next >= queue.length) {
                    return Promise.resolve();
                }

                var base = queue[next++];

                return probe(base).then(function (result) {
                    if (result.server) {
                        add(result.server);
                    } else if (result.status > 0 && /^[a-z]+:\/\/[^\/]+$/i.test(base)) {
                        // Something answers at the root: maybe Jellyfin with a base URL
                        var retry = BASE_PATHS.map(function (path) {
                            return base + path;
                        }).filter(function (url) {
                            return !queued[url] && (queued[url] = true);
                        });
                        queue.splice.apply(queue, [next, 0].concat(retry));
                    }

                    return worker();
                });
            }

            var workers = [];

            for (var i = 0; i < Math.min(T.discovery.concurrency, queue.length); i++) {
                workers.push(worker());
            }

            return Promise.all(workers);
        }

        scan.done = getNetwork().then(function (network) {
            var hosts = targetHosts(network);
            var known = unique(rememberedList('discoveryAddresses').concat(savedAddresses(), previous.map(function (server) {
                return server.Address;
            })).map(privateBase));
            var queue = known.slice();

            ENDPOINTS.forEach(function (endpoint) {
                hosts.forEach(function (host) {
                    queue.push(endpoint.replace('{host}', host));
                });
            });

            console.log('[Tizen] Searching for servers at ' + known.length + ' known addresses and ' + hosts.length + ' hosts'
                + (network ? ' near ' + network.ip : ''));

            return run(queue);
        }).catch(function (err) {
            console.warn('[Tizen] Server search failed', err);
        }).then(function () {
            scan.finished = T.now();
            console.log('[Tizen] Server search finished in ' + (scan.finished - scan.started) + ' ms: ' + scan.servers.length + ' found');
            notify();
            return scan.servers;
        });

        return scan;
    }

    function isRecent(scan) {
        return !!scan && (!scan.finished || T.now() - scan.finished <= MAX_AGE);
    }

    T.discovery = {
        // Time to wait for an answer (ms). A missing host doesn't answer: ARP fails after about 3 s.
        probeTimeout: 1500,

        // Probes at once: few, not to load a slow TV during the start nor look like an attack to the router
        concurrency: T.tizenVersion > 0 && T.tizenVersion < 5 ? 16 : 32,

        // The current scan, or a new one if there is none or the last one is old
        get: function () {
            if (!isRecent(discovery)) {
                discovery = scanNetwork(discovery ? discovery.servers : []);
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
        },

        // Is a scan needed now: nothing is saved yet, or the user is choosing a server
        isNeeded: function () {
            return !savedServers().length || SERVER_PAGES.test(location.hash);
        },

        // For Jellyfin Web's findServers (on every start): the servers that aren't saved. Jellyfin Web would merge a
        // found server into the saved one with the same Id, switching it to the found address (an HTTPS server to
        // HTTP; any host answering with the Id of the server would get its access token). Without a scan when it
        // isn't needed: the results of a recent scan or nothing.
        findNew: function (timeoutMs) {
            var found = T.discovery.isNeeded()
                ? T.discovery.find(timeoutMs)
                : Promise.resolve(isRecent(discovery) ? discovery.servers.slice() : []);

            return found.then(function (servers) {
                var saved = savedServers().map(function (server) {
                    return server.Id;
                });

                return servers.filter(function (server) {
                    return saved.indexOf(server.Id) === -1;
                });
            });
        }
    };

    // Search early on the first start: Jellyfin Web asks for servers and waits for them for 1 s
    window.addEventListener('load', function () {
        if (T.discovery.isNeeded()) {
            T.discovery.get();
        }
    });
})(window.JellyfinTizen);
