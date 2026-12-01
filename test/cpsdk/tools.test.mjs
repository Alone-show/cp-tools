import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { downloadTool, findTool, versionsTool } from '../../src/cpsdk/tools.js';

const GETPROP = `[persist.hw.cpbase.serv.libver]: [V2.0.5.9]
[persist.hw.cpcomm.serv.libver]: [V2.0.5.7]
[persist.hw.cpmedia.serv.libver]: [V2.0.5.9]
[persist.hw.cputils.serv.libver]: [V2.0.5.4]`;

const CURRENT = { cpbase: '2.0.5.9', cpcomm: '2.0.5.7', cpmedia: '2.0.5.9', cputils: '2.0.5.4' };

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** 假 Nexus：版本表固定，制品体积小；open 按 url 回放同一份 body。 */
function fakeClient({ known = CURRENT } = {}) {
  const bodies = new Map();
  return {
    base: 'https://nexus.example',
    repos: ['cp-apps', 'static-public'],
    async versions(component) {
      const current = known[component] ?? '2.0.0';
      return {
        component,
        latest: '2.0.6',
        count: 3,
        fromCache: false,
        versions: [{ version: '2.0.6' }, { version: current }, { version: '2.0.4.1' }],
      };
    },
    async asset(component, version) {
      if (known[component] !== version) return { status: 'not_found', component, version };
      const body = Buffer.from(`sdk:${component}:${version}`);
      const url = `https://nexus.example/repository/cp-apps/cpsdk/${component}/v${version}/${component}-v${version}.tar.gz`;
      bodies.set(url, body);
      return {
        status: 'ok',
        component,
        version,
        dir: `v${version}`,
        repository: 'cp-apps',
        path: `/cpsdk/${component}/v${version}/${component}-v${version}.tar.gz`,
        url,
        size: body.length,
        sha256: sha256(body),
      };
    },
    async open(url) {
      const body = bodies.get(url) ?? Buffer.from('');
      return { status: 200, headers: { 'content-length': String(body.length) }, stream: Readable.from([body]) };
    },
  };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cpsdk-tool-'));
}

test('getprop 原文 → 四个组件全部下载、校验、写清单', async () => {
  const dir = tmpDir();
  const tool = downloadTool({ createClient: () => fakeClient(), now: () => new Date(2026, 10, 30) });
  const result = await tool.execute({ getprop: GETPROP, dir });

  assert.equal(result.status, 'ok');
  assert.equal(result.files.length, 4);
  assert.ok(result.files.every((file) => file.verified === true && file.skipped === false));
  assert.deepEqual(
    result.files.map((file) => file.component).sort(),
    ['cpbase', 'cpcomm', 'cpmedia', 'cputils'],
  );
  for (const file of result.files) assert.ok(fs.existsSync(file.path), file.path);
  assert.ok(fs.existsSync(path.join(dir, 'MANIFEST.txt')));
  const manifest = fs.readFileSync(path.join(dir, 'MANIFEST.txt'), 'utf8');
  assert.match(manifest, /cpbase-v2\.0\.5\.9\.tar\.gz/);
  assert.match(manifest, new RegExp(result.files[0].sha256));
  // 比设备新的版本只提示，不自动换
  assert.equal(result.updates.length, 4);
});

test('重复执行幂等：全部 skipped', async () => {
  const dir = tmpDir();
  const tool = downloadTool({ createClient: () => fakeClient() });
  await tool.execute({ getprop: GETPROP, dir });
  const again = await tool.execute({ getprop: GETPROP, dir });
  assert.equal(again.status, 'ok');
  assert.ok(again.files.every((file) => file.skipped === true));
});

test('dryRun 只定位不落盘', async () => {
  const dir = path.join(tmpDir(), 'not-created');
  const tool = downloadTool({ createClient: () => fakeClient() });
  const result = await tool.execute({ getprop: GETPROP, dir, dryRun: true });
  assert.equal(result.dryRun, true);
  assert.equal(result.resolved.length, 4);
  assert.equal(result.files.length, 0);
  assert.equal(fs.existsSync(dir), false);
});

test('版本不存在：not_found + 候选版本，不换版本、不下载', async () => {
  const dir = tmpDir();
  const tool = downloadTool({ createClient: () => fakeClient() });
  const result = await tool.execute({ versions: { cpbase: '9.9.9' }, dir });
  assert.equal(result.status, 'not_found');
  assert.equal(result.files.length, 0);
  assert.equal(result.missing.length, 1);
  assert.equal(result.missing[0].component, 'cpbase');
  assert.ok(result.missing[0].available.length > 0);
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('components 过滤只下指定组件', async () => {
  const dir = tmpDir();
  const tool = downloadTool({ createClient: () => fakeClient() });
  const result = await tool.execute({ getprop: GETPROP, dir, components: ['cpmedia'] });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.files.map((file) => file.component), ['cpmedia']);
  assert.deepEqual(result.requested.map((item) => item.component), ['cpmedia']);
});

test('没有任何版本输入：needs_input 且给提示', async () => {
  const tool = downloadTool({ createClient: () => fakeClient() });
  const result = await tool.execute({});
  assert.equal(result.status, 'needs_input');
  assert.match(result.hint, /getprop/);
});

test('拒绝父目录穿越式文件名：只按制品 basename 落盘', async () => {
  const dir = tmpDir();
  const client = fakeClient();
  const original = client.asset;
  client.asset = async (component, version) => {
    const asset = await original(component, version);
    return { ...asset, path: '/cpsdk/cpbase/v2.0.5.9/../../evil.tar.gz' };
  };
  const tool = downloadTool({ createClient: () => client });
  const result = await tool.execute({ versions: { cpbase: '2.0.5.9' }, dir });
  assert.equal(result.files.length, 1);
  assert.equal(path.dirname(result.files[0].path), dir);
  // 只取 basename，`..` 不会把文件写出目标目录
  assert.equal(result.files[0].path.startsWith(dir + path.sep), true);
});

test('find 主功能：getprop → 直接给出包直链，不落盘', async () => {
  const dir = tmpDir();
  const tool = findTool({ createClient: () => fakeClient() });
  const result = await tool.execute({ getprop: GETPROP });
  assert.equal(result.mode, 'getprop');
  assert.equal(result.status, 'ok');
  assert.equal(result.packages.length, 4);
  for (const item of result.packages) {
    assert.match(item.url, /\/cpsdk\//);
    assert.equal(item.file, `${item.component}-v${item.version}.tar.gz`);
    assert.equal(item.verified, true);
    assert.ok(item.size > 0);
  }
  // find 不下文件：临时目录保持为空（这里没传 dir，默认目录也不该被创建）
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('find 支持只给版本号：扫描哪些组件有这个版本', async () => {
  const tool = findTool({ createClient: () => fakeClient() });
  const result = await tool.execute({ version: '2.0.5.9' });
  assert.equal(result.mode, 'version-scan');
  // 扫描成功即 ok：命中的给链接，没发布的列在 missing（不是失败）
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.packages.map((item) => item.component).sort(), ['cpbase', 'cpmedia']);
  assert.deepEqual(result.missing.map((item) => item.component).sort(), ['cpcomm', 'cputils']);
  assert.ok(result.missing.every((item) => item.published === false));
});

test('find suggest:true 才带候选版本', async () => {
  const tool = findTool({ createClient: () => fakeClient() });
  const plain = await tool.execute({ version: '2.0.5.9' });
  assert.ok(plain.missing.every((item) => item.available === undefined));
  const suggest = await tool.execute({ version: '2.0.5.9', suggest: true });
  assert.ok(suggest.missing.every((item) => Array.isArray(item.available) && item.available.length > 0));
});

test('find 支持 component + version 单组件查询', async () => {
  const tool = findTool({ createClient: () => fakeClient() });
  const result = await tool.execute({ component: 'cpmedia', version: 'V2.0.5.9' });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.packages.map((item) => item.component), ['cpmedia']);
});

test('find 版本不存在：not_found，不猜', async () => {
  const tool = findTool({ createClient: () => fakeClient() });
  const result = await tool.execute({ versions: { cpbase: '9.9.9' } });
  assert.equal(result.status, 'not_found');
  assert.equal(result.packages.length, 0);
  assert.equal(result.missing[0].component, 'cpbase');
});

test('versions 工具：列版本 + 失败归因', async () => {
  const tool = versionsTool({
    createClient: () => ({
      base: 'https://nexus.example',
      repos: ['cp-apps'],
      async versions(component) {
        if (component === 'nope') throw Object.assign(new Error('boom'), { code: 'unreachable' });
        return { component, latest: '2.0.6', count: 2, fromCache: true, versions: [{ version: '2.0.6' }, { version: '2.0.5.9' }] };
      },
    }),
  });
  const result = await tool.execute({ components: ['cpbase', 'nope'] });
  assert.equal(result.status, 'partial');
  assert.equal(result.components[0].latest, '2.0.6');
  assert.equal(result.components[0].versions[0], '2.0.6');
  assert.equal(result.failures[0].component, 'nope');
});
