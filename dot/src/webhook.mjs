import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import https from 'node:https';
import ipaddr from 'ipaddr.js';

export function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export function secretKey(secret) {
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) throw Error('Invalid signing secret');
  const raw = secret.slice(6), key = Buffer.from(raw, 'base64');
  if (key.length < 24 || key.length > 64 || key.toString('base64').replace(/=+$/, '') !== raw.replace(/=+$/, '')) throw Error('Invalid signing secret');
  return key;
}
export function callbackUrl(value) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.hash ||
      (u.port && u.port !== '443')) throw Error('Expected HTTPS callback without credentials or fragment, port 443');
  return u;
}
export function publicIP(address) {
  try {
    const ip = ipaddr.process(address);
    // ipaddr.js classifies reserved, loopback, multicast, CGNAT, link-local,
    // mapped, transition and documentation ranges separately from unicast.
    if (ip.range() !== 'unicast') return false;
    return ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::'), 3);
  } catch { return false; }
}
export async function pinnedDestination(value, resolve = lookup) {
  const u = callbackUrl(value);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addresses = await resolve(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({address}) => !publicIP(address))) throw Error('Callback destination is not public');
  return {u, host, ...addresses[0]};
}
export function signedRequest(subscription, body, id, timestamp = Math.floor(Date.now() / 1000)) {
  const bytes = Buffer.from(JSON.stringify(body));
  if (bytes.length > 256 * 1024) throw Error('Event too large');
  const signature = createHmac('sha256', secretKey(subscription.secret)).update(id + '.' + timestamp + '.').update(bytes).digest('base64');
  return {bytes, headers: {
    'Content-Type': 'application/json', 'Content-Length': bytes.length,
    'webhook-id': id, 'webhook-timestamp': String(timestamp),
    'webhook-signature': 'v1,' + signature, 'X-MCP-Subscription-Id': subscription.id
  }};
}
export async function postWebhook(subscription, body, id) {
  const {u, host, address, family} = await pinnedDestination(subscription.url);
  const {bytes, headers} = signedRequest(subscription, body, id);
  return new Promise((resolve, reject) => {
    // One connection per send; use only the validated IP while retaining
    // original URL hostname for TLS verification and Host header.
    const req = https.request(u, {
      method: 'POST', headers, agent: false,
      lookup: (_host, opts, cb) => opts.all
        ? cb(null, [{address, family}]) : cb(null, address, family),
      servername: host, rejectUnauthorized: true,
      signal: AbortSignal.timeout(10_000)
    }, res => {
      let chunks = [], size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > 8192) res.destroy(Error('Callback response too large')); else chunks.push(chunk); });
      res.on('error', reject);
      res.on('end', () => resolve({status: res.statusCode, body: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    req.end(bytes);
  });
}
export async function verifyCallback(subscription, send = postWebhook) {
  const challenge = randomUUID();
  const response = await send(subscription, {type: 'verification', challenge}, 'verify_' + randomUUID());
  let actual;
  try { actual = JSON.parse(response.body).challenge; } catch {}
  if (response.status < 200 || response.status >= 300 || !equal(actual, challenge)) throw Error('Callback challenge failed');
}
