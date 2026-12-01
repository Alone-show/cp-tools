import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { classify, createNexus, NexusError } from '../../src/cpsdk/nexus.js';

const SHA = 'b'.repeat(64);

function jsonResponse(value) {
  const body = Buffer.from(JSON.stringify(value));
  return { status: 200, headers: { 'content-length': String(body.length) }, stream: Readable.from([body]) };
}

/** 按 URL 路由的假传输层：search 走 pages 表，制品走 assets 表。 */
function fakeTransport({ pages = {}, assets = {}, denied = [] } = {}) {
  const calls = [];
  const transport = async ({ url, method = 'GET' }) => {
    calls.push({ url, method });
    const parsed = new URL(url);
    if (parsed.pathname === '/service/rest/v1/search/assets') {
      const repo = parsed.searchParams.get('repository');
      if (denied.includes(repo)) {
        return { status: 403, headers: {}, stream: Readable.from([Buffer.from('')]) };
      }
      const q = parsed.searchParams.get('q');
      const token = parsed.searchParams.get('continuationToken') ?? '';
      const page = pages[`${q}|${token}`] ?? { items: [] };
      return jsonResponse(page);
    }
    const asset = assets[`${method} ${parsed.pathname}`] ?? assets[parsed.pathname];
    if (!asset) return { status: 404, headers: {}, stream: Readable.from([Buffer.from('')]) };
    return asset;
  };
  return { calls, transport };
}

function tmpCache() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cpsdk-')), 'cache.json');
}

test('版本枚举：翻页、过滤噪声、按版本降序、写缓存', async () => {
  const page1 = {
    items: [
      { path: '/cpsdk/cpbase/v2.0.5.9/cpbase-v2.0.5.9.tar.gz', fileSize: 10, repository: 'cp-apps', checksum: { sha256: SHA } },
      { path: '/cpsdk/cpbase/v2.0.5.10/cpbase-v2.0.5.10.tar.gz', fileSize: 11, repository: 'cp-apps' },
      { path: '/cpsdk/cpbase/deadbeef/cpbase-deadbeef.tar.gz', fileSize: 12, repository: 'cp-apps' },
      { path: '/cp-sdk-test-tools-rust/x/cp-sdk-test-tools-cpbase-v2.0.5.9.zip', fileSize: 13, repository: 'cp-apps' },
    ],
    continuationToken: 'next',
  };
  const page2 = {
    items: [
      { path: '/cpsdk/cpbase/v2.0.4.1/cpbase-v2.0.4.1.tar.gz', fileSize: 14, repository: 'cp-apps' },
      { path: '/cpsdk/cpcomm/v9/cpcomm-v9.tar.gz', fileSize: 15, repository: 'cp-apps' },
    ],
  };
  const { calls, transport } = fakeTransport({
    pages: { 'cpsdk/cpbase|': page1, 'cpsdk/cpbase|next': page2 },
  });
  const cacheFile = tmpCache();
  const nx = createNexus({ transport, cacheFile, repos: ['cp-apps'] });
  const data = await nx.versions('cpbase');

  assert.equal(data.latest, '2.0.5.10');
  assert.deepEqual(data.versions.map((item) => item.version), ['2.0.5.10', '2.0.5.9', '2.0.4.1']);
  assert.equal(data.count, 3);
  assert.equal(data.fromCache, false);
  assert.equal(calls.length, 2);

  const again = await nx.versions('cpbase');
  assert.equal(again.fromCache, true);
  assert.equal(calls.length, 2, '缓存命中不应再发请求');

  const refreshed = await nx.versions('cpbase', { refresh: true });
  assert.equal(refreshed.fromCache, false);
  assert.equal(calls.length, 4);
  assert.equal(nx.stats.cacheHits, 1);
});

test('制品定位：索引命中优先，带 size + sha256 + 直链', async () => {
  const index = {
    items: [
      {
        path: '/cpsdk/cpbase/v2.0.5.9/cpbase-v2.0.5.9.tar.gz',
        fileSize: 9372648,
        // 索引里命中的是被聚合的源仓库（匿名 401），下载地址必须换成可匿名读的聚合仓库
        repository: 'linux-apps',
        checksum: { sha256: SHA },
      },
    ],
  };
  const { transport } = fakeTransport({ pages: { 'cpsdk/cpbase/v2.0.5.9|': index } });
  const nx = createNexus({ transport, repos: ['cp-apps'] });
  const asset = await nx.asset('cpbase', '2.0.5.9');

  assert.equal(asset.status, 'ok');
  assert.equal(asset.repository, 'cp-apps');
  assert.equal(asset.source, 'linux-apps');
  assert.equal(asset.size, 9372648);
  assert.equal(asset.sha256, SHA);
  assert.equal(asset.url, 'https://nexus.cpinnov.run/repository/cp-apps/cpsdk/cpbase/v2.0.5.9/cpbase-v2.0.5.9.tar.gz');
});

test('制品定位：索引没收录时 HEAD 兜底换仓库', async () => {
  const headAsset = {
    status: 200,
    headers: { 'content-length': '12345' },
    stream: Readable.from([Buffer.from('')]),
  };
  const { calls, transport } = fakeTransport({
    assets: { 'HEAD /repository/static-public/cpsdk/cputils/v2.0.5.4/cputils-v2.0.5.4.tar.gz': headAsset },
  });
  const nx = createNexus({ transport, repos: ['cp-apps', 'static-public'] });
  const asset = await nx.asset('cputils', '2.0.5.4');

  assert.equal(asset.status, 'ok');
  assert.equal(asset.repository, 'static-public');
  assert.equal(asset.size, 12345);
  assert.equal(asset.sha256, undefined);
  assert.ok(calls.some((call) => call.method === 'HEAD'));
});

test('制品定位：都找不到时返回 not_found，不抛错', async () => {
  const { transport } = fakeTransport();
  const nx = createNexus({ transport, repos: ['cp-apps'] });
  const asset = await nx.asset('cpmedia', '9.9.9');
  assert.equal(asset.status, 'not_found');
  assert.equal(asset.component, 'cpmedia');
});

test('仓库全 403 → forbidden；网络错误 → unreachable', async () => {
  const denied = fakeTransport({ denied: ['cp-apps', 'static-public'] });
  const nx = createNexus({ transport: denied.transport, repos: ['cp-apps', 'static-public'] });
  await assert.rejects(() => nx.versions('cpbase'), (error) => {
    assert.ok(error instanceof NexusError);
    assert.equal(classify(error).status, 'forbidden');
    return true;
  });

  const offline = createNexus({
    transport: async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND nexus.cpinnov.run'), { code: 'ENOTFOUND' });
    },
    repos: ['cp-apps'],
  });
  await assert.rejects(() => offline.versions('cpbase'), (error) => {
    assert.equal(classify(error).status, 'unreachable');
    return true;
  });
});

test('组件名非法直接拒绝，不发请求', async () => {
  const { calls, transport } = fakeTransport();
  const nx = createNexus({ transport });
  await assert.rejects(() => nx.versions('bad/name'), /组件名不合法/);
  assert.equal(calls.length, 0);
});
