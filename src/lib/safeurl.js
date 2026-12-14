// Outbound network guard: validates URLs, resolves DNS and blocks private / credential-bearing destinations,
// re-validates every redirect hop, enforces timeouts and byte caps.
import dns from 'node:dns/promises';
import net from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { config } from '../config.js';
import { redact } from './util.js';

export class UnsafeUrlError extends Error {
  constructor(msg) { super(msg); this.name = 'UnsafeUrlError'; this.code = 'UNSAFE_URL'; }
}

function ipv4ToInt(ip) { return ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0; }
const V4_BLOCKS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([b, m]) => [ipv4ToInt(b), m]);

/** Expand an IPv6 address (any notation, incl. embedded dotted IPv4 and zone ids) to 8 numeric groups. */
export function ipv6Groups(ip) {
  let s = String(ip).toLowerCase().replace(/%.*$/, '');
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const n = ipv4ToInt(dotted[1]);
    s = s.slice(0, -dotted[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const groups = tail !== undefined ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  if (groups.length !== 8) return null;
  return groups.map((g) => parseInt(g || '0', 16));
}

const v4FromGroups = (a, b) => `${a >>> 8}.${a & 255}.${b >>> 8}.${b & 255}`;

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    return V4_BLOCKS.some(([b, m]) => (n >>> (32 - m)) === (b >>> (32 - m)));
  }
  if (net.isIPv6(ip)) {
    const g = ipv6Groups(ip);
    if (!g || g.some((x) => Number.isNaN(x))) return true;
    const zero = (from, to) => g.slice(from, to).every((x) => x === 0);
    if (zero(0, 8)) return true; // ::
    if (zero(0, 7) && g[7] === 1) return true; // ::1
    // IPv4 hidden inside IPv6 → judge it as IPv4.
    if (zero(0, 5) && g[5] === 0xffff) return isPrivateIp(v4FromGroups(g[6], g[7])); // ::ffff:a.b.c.d (mapped)
    if (zero(0, 6)) return isPrivateIp(v4FromGroups(g[6], g[7])); // ::a.b.c.d (compatible, deprecated)
    if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return isPrivateIp(v4FromGroups(g[6], g[7])); // NAT64 64:ff9b::/96
    if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true; // local-use NAT64 64:ff9b:1::/48
    if (g[0] === 0x2002) return isPrivateIp(v4FromGroups(g[1], g[2])); // 6to4 2002::/16
    if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo 2001::/32 (can tunnel to anything)
    if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
    if (g[0] === 0x100 && zero(1, 4)) return true; // discard 100::/64
    if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true; // link-local fe80::/10, site-local fec0::/10
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast
    return false;
  }
  return true;
}

function hostAllowedPrivate(host) {
  return config.allowPrivateHosts.some((h) => h.toLowerCase() === host.toLowerCase());
}

// Synchronous structural validation (scheme, credentials, ports, host allow-lists).
export function validateUrlShape(raw, { allowHttp = true, allowedHosts = null } = {}) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw new UnsafeUrlError('Not a valid URL'); }
  if (!['https:', 'http:'].includes(u.protocol)) throw new UnsafeUrlError(`Scheme ${u.protocol} not allowed`);
  if (u.protocol === 'http:' && !allowHttp) throw new UnsafeUrlError('HTTPS required');
  if (u.username || u.password) throw new UnsafeUrlError('Credential-bearing URLs are not allowed');
  if (u.port && !['80', '443', ''].includes(u.port) && !hostAllowedPrivate(u.hostname) && !hostAllowedPrivate(u.host)) {
    throw new UnsafeUrlError('Non-standard ports are not allowed');
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i.test(host) && !hostAllowedPrivate(host) && !hostAllowedPrivate(u.host)) {
    throw new UnsafeUrlError('Internal hostnames are not allowed');
  }
  if (allowedHosts && !allowedHosts.some((h) => host === h || host.endsWith('.' + h) || u.host === h)) {
    throw new UnsafeUrlError(`Host ${host} is not an allowed destination`);
  }
  return u;
}

export async function assertPublicDestination(u) {
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (hostAllowedPrivate(host) || hostAllowedPrivate(u.host)) return;
  let addrs;
  if (net.isIP(host)) addrs = [host];
  else {
    try { addrs = (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address); }
    catch { throw new UnsafeUrlError(`DNS lookup failed for ${host}`); }
  }
  if (!addrs.length || addrs.some(isPrivateIp)) throw new UnsafeUrlError(`Destination ${host} resolves to a private or reserved address`);
}

/**
 * Connection-time guard against DNS rebinding: the address the socket actually connects to is checked,
 * not only the address seen by the earlier lookup.
 */
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true, verbatim: true }).then((list) => {
    const allowed = hostAllowedPrivate(hostname);
    if (!list.length || (!allowed && list.some((a) => isPrivateIp(a.address)))) {
      return callback(new UnsafeUrlError(`Destination ${hostname} resolves to a private or reserved address`));
    }
    if (options && options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  }, (err) => callback(err));
}
const pinnedAgent = new Agent({ connect: { lookup: guardedLookup } });

/**
 * Fetch with SSRF protection. Returns { status, headers, url, buffer, text() }.
 * Redirects are followed manually (max 5) and each hop is re-validated.
 */
export async function safeFetch(raw, opts = {}) {
  const {
    method = 'GET', headers = {}, body, timeoutMs = config.fetchTimeoutMs, maxBytes = config.fetchMaxBytes,
    allowedHosts = null, allowHttp = true, maxRedirects = 5, counter = null,
  } = opts;
  let url = validateUrlShape(raw, { allowHttp, allowedHosts });
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertPublicDestination(url);
    if (counter) counter.use();
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(new Error('timeout')); }, timeoutMs);
    let res;
    try {
      res = await undiciFetch(url, {
        method, body, redirect: 'manual', signal: ctrl.signal, dispatcher: pinnedAgent,
        headers: { 'user-agent': config.userAgent, ...headers },
      });
    } catch (e) {
      clearTimeout(timer);
      const err = new Error(`Request to ${url.host} failed: ${timedOut ? 'timeout' : redact(e.cause?.code || e.message)}`);
      err.code = timedOut ? 'TIMEOUT' : (e.cause?.code || 'NETWORK');
      throw err;
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      clearTimeout(timer);
      const loc = res.headers.get('location');
      if (!loc) throw new Error('Redirect without location');
      url = validateUrlShape(new URL(loc, url).toString(), { allowHttp, allowedHosts });
      continue;
    }
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared && declared > maxBytes) { clearTimeout(timer); ctrl.abort(); throw Object.assign(new Error(`Response too large (${declared} bytes > ${maxBytes})`), { code: 'TOO_LARGE' }); }
    const chunks = [];
    let total = 0;
    try {
      if (res.body) {
        for await (const chunk of res.body) {
          if (timedOut) throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
          total += chunk.length;
          if (total > maxBytes) { ctrl.abort(); throw Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { code: 'TOO_LARGE' }); }
          chunks.push(chunk);
        }
      }
    } finally { clearTimeout(timer); }
    const buffer = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    return {
      status: res.status, ok: res.ok, headers: res.headers, url: url.toString(), buffer,
      text: () => buffer.toString('utf8'),
      json: () => JSON.parse(buffer.toString('utf8')),
    };
  }
  throw new Error('Too many redirects');
}

// Per-run request budget.
export function requestCounter(limit) {
  let n = 0;
  return {
    use() { n += 1; if (n > limit) throw Object.assign(new Error(`Per-run request limit (${limit}) reached`), { code: 'BUDGET' }); },
    get count() { return n; },
  };
}
