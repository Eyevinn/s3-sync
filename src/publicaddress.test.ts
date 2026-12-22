import dns from 'dns';
import http from 'http';
import net, { AddressInfo } from 'net';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { syncAllBuckets } from './allbuckets';
import { BucketConfig, createS3Client } from './index';
import { isPublicAddress, REFUSED_MESSAGE } from './publicaddress';

const PUBLIC_V4 = { address: '93.184.216.34', family: 4 };
const PUBLIC_V6 = { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 };
const PRIVATE_V4 = { address: '10.1.2.3', family: 4 };
const DEST_HOST = 'dest.example.test';

type Answer = { address: string; family: number }[] | Error;

interface Seen {
  host: string;
  method: string;
  url: string;
}

const LARGE = 600 * 1024 * 1024;

function xml(body: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>${body}`;
}

/**
 * Minimal S3 endpoint. Closes every connection, so each request needs a new one.
 */
function fakeS3(seen: Seen[], opts: { size?: number; status?: number } = {}) {
  const size = opts.size ?? 4;
  return http.createServer((req, res) => {
    const url = req.url || '';
    const method = req.method || '';
    const host = (req.headers.host || '').split(':')[0];
    seen.push({ host, method, url });
    res.setHeader('connection', 'close');
    req.resume();
    req.on('end', () => {
      const isDest = host === DEST_HOST;
      if (isDest && opts.status) {
        res.statusCode = opts.status;
        if (opts.status < 400) {
          res.setHeader('location', 'http://10.0.0.1/elsewhere');
        }
        return res.end(xml('<Error><Code>Nope</Code></Error>'));
      }
      if (method === 'GET' && url.startsWith('/?')) {
        return res.end(
          xml(
            '<ListAllMyBucketsResult><Buckets><Bucket><Name>a</Name></Bucket></Buckets></ListAllMyBucketsResult>'
          )
        );
      }
      if (url.includes('list-type=2')) {
        const key = isDest ? 'instance/a/stale' : 'file';
        return res.end(
          xml(
            `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${key}</Key><Size>${size}</Size></Contents></ListBucketResult>`
          )
        );
      }
      if (method === 'HEAD') {
        res.setHeader('content-length', size);
        return res.end();
      }
      if (method === 'GET') return res.end('data');
      if (method === 'POST' && url.includes('uploads')) {
        return res.end(
          xml(
            '<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>'
          )
        );
      }
      if (method === 'POST') {
        return res.end(
          xml(
            '<CompleteMultipartUploadResult><ETag>e</ETag></CompleteMultipartUploadResult>'
          )
        );
      }
      if (method === 'DELETE') res.statusCode = 204;
      res.setHeader('etag', '"e"');
      res.end();
    });
  });
}

describe('public-dest-only guard', () => {
  const seen: Seen[] = [];
  let server: http.Server | undefined;
  let port = 0;
  let stagingDir = '';

  async function listen(opts: Parameters<typeof fakeS3>[1] = {}) {
    const s = fakeS3(seen, opts);
    server = s;
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    port = (s.address() as AddressInfo).port;
  }

  /** Answers for DEST_HOST, one per lookup; the last one repeats. */
  function resolveDestAs(...answers: Answer[]) {
    let lookups = 0;
    const realLookup = dns.lookup;
    return jest.spyOn(dns, 'lookup').mockImplementation(((
      hostname: string,
      options: any,
      callback: any
    ) => {
      if (hostname !== DEST_HOST) {
        return (realLookup as any)(hostname, options, callback);
      }
      const answer = answers[Math.min(lookups++, answers.length - 1)];
      process.nextTick(() =>
        answer instanceof Error ? callback(answer) : callback(null, answer)
      );
    }) as any);
  }

  /**
   * Public addresses cannot be reached from a test, so once the guard has
   * accepted an answer the socket is sent to the local server instead.
   */
  function routeGuardedConnectionsLocally() {
    jest
      .spyOn(http.Agent.prototype as any, 'createConnection')
      .mockImplementation(((options: any, callback: any) => {
        if (!options.lookup) return net.createConnection(options, callback);
        return net.createConnection(
          {
            ...options,
            lookup: (host: string, o: any, cb: any) =>
              options.lookup(host, o, (err: Error | null) =>
                cb(err, [{ address: '127.0.0.1', family: 4 }])
              )
          },
          callback
        );
      }) as any);
  }

  function destConfig(extra: Partial<BucketConfig> = {}): BucketConfig {
    return {
      s3url: new URL('s3://backup/instance/?public-dest-only=1'),
      s3endpoint: `http://${DEST_HOST}:${port}`,
      s3accessKey: 'ACCESSKEY',
      s3secretKey: 'SECRETKEY',
      publicAddressOnly: true,
      ...extra
    };
  }

  function list(cfg: BucketConfig) {
    return createS3Client(cfg).send(
      new ListObjectsV2Command({ Bucket: 'backup' })
    );
  }

  function runAll(dest: BucketConfig) {
    return syncAllBuckets({
      // the source is private (loopback) and not guarded
      source: {
        s3endpoint: `http://127.0.0.1:${port}`,
        s3accessKey: 'ACCESSKEY',
        s3secretKey: 'SECRETKEY'
      },
      dest,
      deleteOnDest: true,
      stagingDir
    });
  }

  const sentToDest = () =>
    seen.filter((r) => r.host === DEST_HOST).map((r) => r.method);

  beforeEach(() => {
    seen.length = 0;
    stagingDir = mkdtempSync(join(tmpdir(), 's3sync-test-'));
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    rmSync(stagingDir, { recursive: true, force: true });
    const s = server;
    if (s) await new Promise((resolve) => s.close(resolve));
    server = undefined;
  });

  it.each(['8.8.8.8', PUBLIC_V4.address, PUBLIC_V6.address, '::ffff:8.8.8.8'])(
    'treats %s as public',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    }
  );

  it.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fe80::1',
    'fe80::1%eth0',
    'fc00::1',
    'fd12::1',
    'ff02::1',
    '2001:db8::1',
    '2002:a00:1::',
    '64:ff9b::a00:1',
    '::ffff:10.0.0.1',
    '::ffff:7f00:1',
    'not-an-address'
  ])('treats %s as not public', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it('lists, uploads and deletes on a public destination', async () => {
    await listen();
    resolveDestAs([PUBLIC_V4, PUBLIC_V6]);
    routeGuardedConnectionsLocally();
    const summary = await runAll(destConfig());
    expect(summary.failed).toBe(0);
    expect(sentToDest()).toEqual(['GET', 'PUT', 'DELETE']);
  });

  it('uploads a large object to a public destination', async () => {
    await listen({ size: LARGE });
    resolveDestAs([PUBLIC_V4]);
    routeGuardedConnectionsLocally();
    const summary = await runAll(destConfig());
    expect(summary.failed).toBe(0);
    expect(sentToDest()).toEqual([
      'GET',
      'POST',
      ...Array(6).fill('PUT'),
      'POST',
      'DELETE'
    ]);
  });

  it('checks again on the large-object path and sends nothing once private', async () => {
    await listen({ size: LARGE });
    resolveDestAs([PUBLIC_V4], [PRIVATE_V4]);
    routeGuardedConnectionsLocally();
    const summary = await runAll(destConfig());
    expect(summary.buckets[0]).toMatchObject({
      status: 'failed',
      error: REFUSED_MESSAGE
    });
    expect(sentToDest()).toEqual(['GET']);
  });

  it('refuses a later connection when the name rebinds to a private address', async () => {
    await listen();
    resolveDestAs([PUBLIC_V4], [PRIVATE_V4]);
    routeGuardedConnectionsLocally();
    const cfg = destConfig();
    await list(cfg);
    await expect(list(cfg)).rejects.toThrow(REFUSED_MESSAGE);
    expect(sentToDest()).toEqual(['GET']);
  });

  it('checks an SDK retry again', async () => {
    await listen({ status: 503 });
    resolveDestAs([PUBLIC_V4], [PRIVATE_V4]);
    routeGuardedConnectionsLocally();
    await expect(list(destConfig())).rejects.toThrow(REFUSED_MESSAGE);
    expect(sentToDest()).toEqual(['GET']);
  });

  it('does not follow a redirect from the destination', async () => {
    await listen({ status: 307 });
    resolveDestAs([PUBLIC_V4]);
    routeGuardedConnectionsLocally();
    await expect(list(destConfig())).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });

  it.each<[string, Answer]>([
    ['a mixed public and private answer', [PUBLIC_V4, PRIVATE_V4]],
    ['a private AAAA answer', [PUBLIC_V4, { address: 'fd00::1', family: 6 }]],
    ['an empty answer', []],
    ['a failed lookup', new Error('getaddrinfo ENOTFOUND')]
  ])('sends nothing on %s', async (_name, answer) => {
    await listen();
    resolveDestAs(answer);
    routeGuardedConnectionsLocally();
    const summary = await runAll(destConfig());
    expect(summary.failed).toBe(1);
    expect(summary.buckets[0].error).not.toContain(PRIVATE_V4.address);
    expect(sentToDest()).toEqual([]);
  });

  it.each([
    'http://127.0.0.1',
    'https://127.0.0.1',
    'http://[::1]',
    'http://[::ffff:127.0.0.1]',
    'https://10.0.0.1',
    'http://localhost'
  ])('refuses the private destination endpoint %s', async (endpoint) => {
    await listen();
    const connect = jest.spyOn(net.Socket.prototype, 'connect');
    await expect(
      list(destConfig({ s3endpoint: `${endpoint}:${port}` }))
    ).rejects.toThrow(REFUSED_MESSAGE);
    expect(seen).toEqual([]);
    if (!endpoint.includes('localhost')) {
      expect(connect).not.toHaveBeenCalled();
    }
  });

  it('does no check without the parameter', async () => {
    await listen();
    const summary = await runAll(
      destConfig({
        s3endpoint: `http://localhost:${port}`,
        publicAddressOnly: false
      })
    );
    expect(summary.failed).toBe(0);
    expect(seen.map((r) => r.method)).toContain('PUT');
  });
});
