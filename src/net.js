/**
 * Network workaround for this host.
 *
 * api.telegram.org has AAAA records here but IPv6 is black-holed:
 *   curl -6 https://api.telegram.org  ->  000 (never connects)
 *   curl    https://api.telegram.org  ->  HTTP replies arrive (404 for a bad token)
 *
 * Node 20+ enables Happy Eyeballs (autoSelectFamily) and `verbatim: true` DNS,
 * under which global fetch — what grammy uses — fails in ~280ms with "fetch failed".
 * Measured on this box (Nov 9):
 *
 *   node default                                    FAIL 281ms
 *   node --dns-result-order=ipv4first               FAIL 273ms   <-- the CLI flag alone is NOT enough
 *   dns order ipv4first + autoSelectFamily false     OK   1130ms
 *
 * Both calls are required: setDefaultResultOrder('ipv4first') also turns off
 * `verbatim`, and autoSelectFamily=false stops Node from racing the dead v6 route.
 * Must run before any request is made, hence this module is imported at the top
 * of index.js. The sibling opencode bot solves the same problem with
 * https.Agent({family: 4}); this is the fetch-era equivalent.
 */
import dns from 'node:dns';
import net from 'node:net';

export function forceIPv4(enabled = true) {
  if (!enabled) return { dnsOrder: '(untouched)', autoSelectFamily: '(untouched)' };
  try {
    dns.setDefaultResultOrder('ipv4first');
  } catch (err) {
    console.warn('[net] could not set DNS result order:', err.message);
  }
  const r = net.setDefaultAutoSelectFamily?.(false);
  void r; // returns void in Node 22; the getter below is what proves it stuck
  return {
    dnsOrder: dns.getDefaultResultOrder?.() ?? 'unknown',
    autoSelectFamily: net.getDefaultAutoSelectFamily?.() ?? 'unsupported',
  };
}
