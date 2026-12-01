import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { defaultDir, extractDebs, fetchAsset, freeBytes, sha256File } from '../../src/cpsdk/download.js';

const BODY = Buffer.from('cpsdk-fixture-'.repeat(64));
const SHA = crypto.createHash('sha256').update(BODY).digest('hex');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cpsdk-dl-'));
}

function assetFor(version = '2.0.5.9', overrides = {}) {
  return {
    component: 'cpbase',
    version,
    repository: 'cp-apps',
    path: `/cpsdk/cpbase/v${version}/cpbase-v${version}.tar.gz`,
    url: `https://nexus.example/repository/cp-apps/cpsdk/cpbase/v${version}/cpbase-v${version}.tar.gz`,
    size: BODY.length,
    sha256: SHA,
    ...overrides,
  };
}

function nxServing(body = BODY, status = 200) {
  return {
    open: async () => ({ status, headers: { 'content-length': String(body.length) }, stream: Readable.from([body]) }),
  };
}

test('下载成功：落盘、sha256 一致、无 .part 残留', async () => {
  const dir = tmpDir();
  const result = await fetchAsset({ nx: nxServing(), asset: assetFor(), dir });
  assert.equal(result.status, 'ok');
  assert.equal(result.verified, true);
  assert.equal(result.size, BODY.length);
  assert.equal(result.sha256, SHA);
  assert.ok(fs.existsSync(path.join(dir, 'cpbase-v2.0.5.9.tar.gz')));
  assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.part')).length, 0);
});

test('重复下载幂等：体积+sha 一致时跳过', async () => {
  const dir = tmpDir();
  await fetchAsset({ nx: nxServing(), asset: assetFor(), dir });
  const again = await fetchAsset({ nx: nxServing(), asset: assetFor(), dir });
  assert.equal(again.status, 'skipped');
  const forced = await fetchAsset({ nx: nxServing(), asset: assetFor(), dir, force: true });
  assert.equal(forced.status, 'ok');
});

test('sha256 不一致：删掉文件并报 checksum', async () => {
  const dir = tmpDir();
  const result = await fetchAsset({ nx: nxServing(), asset: assetFor('2.0.5.9', { sha256: 'f'.repeat(64) }), dir });
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'checksum');
  assert.equal(fs.existsSync(path.join(dir, 'cpbase-v2.0.5.9.tar.gz')), false);
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('HTTP 403 / 非 200 不写文件', async () => {
  const dir = tmpDir();
  const forbidden = await fetchAsset({ nx: nxServing(Buffer.from(''), 403), asset: assetFor(), dir });
  assert.equal(forbidden.status, 'error');
  assert.equal(forbidden.code, 'forbidden');
  const notFound = await fetchAsset({ nx: nxServing(Buffer.from(''), 404), asset: assetFor(), dir });
  assert.equal(notFound.status, 'error');
  assert.equal(notFound.code, 'http_error');
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('下载已取消：抛 AbortError，不留半截文件', async () => {
  const dir = tmpDir();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => fetchAsset({ nx: nxServing(), asset: assetFor(), dir, signal: controller.signal }));
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('抽 deb：把 tarball 里的 *.deb 放到 deb_arm64/', async () => {
  const dir = tmpDir();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cpsdk-tar-'));
  fs.writeFileSync(path.join(work, 'libCPBase_2.0.5.9_arm64.deb'), 'fake-deb');
  fs.writeFileSync(path.join(work, 'README.txt'), 'ignore me');
  const tarball = path.join(dir, 'cpbase-v2.0.5.9.tar.gz');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  await promisify(execFile)('tar', ['-czf', tarball, '-C', work, '.']);

  const result = await extractDebs({ tarball, dir });
  assert.equal(result.ok, true);
  assert.deepEqual(result.files.map((item) => item.name), ['libCPBase_2.0.5.9_arm64.deb']);
  assert.ok(fs.existsSync(path.join(dir, 'deb_arm64', 'libCPBase_2.0.5.9_arm64.deb')));
  assert.equal(fs.existsSync(path.join(dir, 'deb_arm64', 'README.txt')), false);
});

test('默认目录：DSH_CPSDK_DOWNLOAD_DIR 下的 cpsdk_YYYYMMDD', () => {
  const root = tmpDir();
  const previous = process.env.DSH_CPSDK_DOWNLOAD_DIR;
  process.env.DSH_CPSDK_DOWNLOAD_DIR = root;
  try {
    const dir = defaultDir(new Date(2026, 10, 30, 12, 0, 0));
    assert.equal(dir, path.join(root, 'cpsdk_20261130'));
  } finally {
    if (previous === undefined) delete process.env.DSH_CPSDK_DOWNLOAD_DIR;
    else process.env.DSH_CPSDK_DOWNLOAD_DIR = previous;
  }
});

test('工具函数：sha256File 与 freeBytes', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'a.bin');
  fs.writeFileSync(file, BODY);
  assert.equal(await sha256File(file), SHA);
  const free = await freeBytes(dir);
  assert.ok(free === null || free > 0);
});
