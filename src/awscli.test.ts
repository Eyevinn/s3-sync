import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { BucketConfig, doSync } from './index';

// A stand-in for the AWS CLI that records the arguments it was started with
const FAKE_AWS = `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify(args) + '\\n');
if (args.includes('head-object')) {
  process.stdout.write('{"ContentLength":1}');
}
`;

describe('AWS CLI invocation', () => {
  const originalPath = process.env.PATH;
  let dir: string;
  let marker: string;
  let payload: string;
  let log: jest.SpyInstance;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 's3sync-'));
    marker = join(dir, 'marker');
    // Creates the marker file if any of it is interpreted by a shell
    payload = `;(>${marker});$(>${marker})&'`;
    writeFileSync(join(dir, 'aws'), FAKE_AWS);
    chmodSync(join(dir, 'aws'), 0o755);
    process.env.PATH = `${dir}:${originalPath}`;
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    log.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  const calls = (): string[][] =>
    readFileSync(join(dir, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

  const config = (url: string, endpoint: string): BucketConfig => ({
    s3url: new URL(url),
    s3endpoint: endpoint,
    s3accessKey: 'access',
    s3secretKey: 'secret'
  });

  it('passes URLs, key and endpoint unchanged in single file copy', async () => {
    const endpoint = `http://localhost:9000/${payload}`;
    const source = config(`s3://src/file${payload}`, endpoint);
    const dest = config(`s3://dst/out${payload}`, endpoint);
    source.key = `file ${payload}`;

    await doSync({ source, dest, singleFile: true, stagingDir: dir });

    expect(existsSync(marker)).toBe(false);
    const [head, download, upload] = calls();
    expect(head).toEqual([
      's3api',
      `--endpoint-url=${endpoint}`,
      'head-object',
      '--bucket',
      'src',
      '--key',
      source.key
    ]);
    expect(download.slice(0, 4)).toEqual([
      's3',
      `--endpoint-url=${endpoint}`,
      'cp',
      source.s3url.toString()
    ]);
    expect(upload[4]).toBe(dest.s3url.toString());
    expect(upload).toHaveLength(5);
  });

  it('passes URLs, endpoint and staging dir unchanged in directory sync', async () => {
    const endpoint = `http://localhost:9000/${payload}`;
    const source = config(`s3://src/dir${payload}/`, endpoint);
    const dest = config(`s3://dst/dir${payload}/`, endpoint);
    const stagingDir = join(dir, 'staging $HOME *');

    await doSync({ source, dest, stagingDir });

    expect(existsSync(marker)).toBe(false);
    const [download, upload] = calls();
    expect(download).toHaveLength(5);
    expect(download[3]).toBe(source.s3url.toString());
    expect(download[4].startsWith(`${stagingDir}/`)).toBe(true);
    expect(upload).toEqual([
      's3',
      `--endpoint-url=${endpoint}`,
      'sync',
      download[4],
      dest.s3url.toString()
    ]);
  });

  it('ignores trailing spaces in the endpoint', async () => {
    const source = config('s3://src/dir/', 'http://localhost:9000  ');
    const dest = config('s3://dst/dir/', 'http://localhost:9000  ');

    await doSync({ source, dest, stagingDir: dir });

    expect(calls()[0][1]).toBe('--endpoint-url=http://localhost:9000');
  });

  it('logs why the AWS CLI could not be started', async () => {
    const source = config('s3://src/dir/', '');
    const dest = config('s3://dst/dir/', '');
    const awsCliPath = join(dir, 'missing');

    await expect(
      doSync({ source, dest, stagingDir: dir, awsCliPath })
    ).rejects.toThrow('Sync to staging dir failed');

    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/^Failed to run AWS CLI: .*ENOENT/)
    );
  });
});
