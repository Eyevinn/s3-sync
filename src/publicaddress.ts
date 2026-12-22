import dns from 'dns';
import http from 'http';
import https from 'https';
import { BlockList, LookupFunction, isIP } from 'net';

export const PUBLIC_DEST_ONLY_PARAM = 'public-dest-only';

export const REFUSED_MESSAGE = `destination refused: ${PUBLIC_DEST_ONLY_PARAM}=1 allows public addresses only and the destination host is not limited to them`;

export function wantsPublicAddressOnly(destUrl: URL): boolean {
  return destUrl.searchParams.get(PUBLIC_DEST_ONLY_PARAM) === '1';
}

const nonPublicV4 = new BlockList();
(
  [
    ['0.0.0.0', 8], // "this network", unspecified
    ['10.0.0.0', 8], // private
    ['100.64.0.0', 10], // carrier-grade NAT
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local
    ['172.16.0.0', 12], // private
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.0.2.0', 24], // documentation
    ['192.88.99.0', 24], // 6to4 relay anycast
    ['192.168.0.0', 16], // private
    ['198.18.0.0', 15], // benchmarking
    ['198.51.100.0', 24], // documentation
    ['203.0.113.0', 24], // documentation
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4] // reserved and broadcast
  ] as const
).forEach(([net, prefix]) => nonPublicV4.addSubnet(net, prefix, 'ipv4'));

const v4Mapped = new BlockList();
v4Mapped.addSubnet('::ffff:0:0', 96, 'ipv6');

// Everything outside global unicast is refused: unspecified, loopback,
// unique-local, link-local, multicast, translation prefixes and reserved space
const globalUnicastV6 = new BlockList();
globalUnicastV6.addSubnet('2000::', 3, 'ipv6');

const nonPublicV6 = new BlockList();
(
  [
    ['2001::', 23], // IETF protocol assignments, including Teredo
    ['2001:db8::', 32], // documentation
    ['2002::', 16], // 6to4, embeds an arbitrary IPv4 address
    ['3fff::', 20] // documentation
  ] as const
).forEach(([net, prefix]) => nonPublicV6.addSubnet(net, prefix, 'ipv6'));

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !nonPublicV4.check(address, 'ipv4');
  if (family !== 6 || address.includes('%')) return false;
  if (v4Mapped.check(address, 'ipv6')) {
    // judged by its IPv4: BlockList applies IPv4 rules to mapped addresses
    return !nonPublicV4.check(address, 'ipv6');
  }
  return (
    globalUnicastV6.check(address, 'ipv6') &&
    !nonPublicV6.check(address, 'ipv6')
  );
}

/**
 * DNS lookup for net.connect that only hands over addresses it has checked. The
 * socket connects to what is returned here, so there is no second lookup.
 */
export const publicLookup = ((
  hostname: string,
  options: dns.LookupOptions,
  callback: (...args: any[]) => void
) => {
  // All answers of both families are checked, whatever the caller asked for
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (
      addresses.length === 0 ||
      !addresses.every((a) => isPublicAddress(a.address))
    ) {
      return callback(new Error(REFUSED_MESSAGE));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}) as LookupFunction;

function guard<T extends http.Agent>(agent: T): T {
  const target = agent as any;
  const createConnection = target.createConnection;
  target.createConnection = function (
    this: http.Agent,
    options: any,
    callback: (err: Error | null, socket?: unknown) => void
  ) {
    // net.connect does not call lookup for an IP literal
    if (isIP(options.host) && !isPublicAddress(options.host)) {
      process.nextTick(callback, new Error(REFUSED_MESSAGE));
      return undefined;
    }
    return createConnection.call(
      this,
      { ...options, lookup: publicLookup },
      callback
    );
  };
  return agent;
}

/**
 * Request handler options for an S3 client that may connect to public
 * addresses only. The agent settings are those of the SDK default.
 */
export function publicOnlyRequestHandler() {
  const agentOptions = { keepAlive: true, maxSockets: 50 };
  return {
    httpAgent: guard(new http.Agent(agentOptions)),
    httpsAgent: guard(new https.Agent(agentOptions))
  };
}
