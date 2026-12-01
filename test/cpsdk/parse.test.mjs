import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assetCandidates,
  compareVersions,
  componentFromKey,
  displayVersion,
  fileNameOf,
  normalizeComponent,
  normalizeVersion,
  parseLibverText,
  versionVariants,
} from '../../src/cpsdk/resolve.js';

const SCREENSHOT = `APOLLO2_10:/ # getprop | grep libver
[persist.hw.cpbase.serv.libver]: [V2.0.5.9]
[persist.hw.cpcomm.serv.libver]: [V2.0.5.7]
[persist.hw.cpmedia.serv.libver]: [V2.0.5.9]
[persist.hw.cputils.serv.libver]: [V2.0.5.4]
APOLLO2_10:/ #`;

test('截图里的 getprop 原样解析出四个组件', () => {
  const { requested, ignored } = parseLibverText(SCREENSHOT);
  assert.deepEqual(
    requested.map((item) => [item.component, item.version]),
    [
      ['cpbase', '2.0.5.9'],
      ['cpcomm', '2.0.5.7'],
      ['cpmedia', '2.0.5.9'],
      ['cputils', '2.0.5.4'],
    ],
  );
  assert.equal(requested[0].key, 'persist.hw.cpbase.serv.libver');
  // 提示行与 shell 提示符不应被当成版本
  assert.ok(ignored.every((item) => item.reason !== 'bad-version'));
});

test('key=value / 无方括号 / 无 serv 段 / CRLF 都能吃', () => {
  const text = [
    'persist.hw.cpbase.serv.libver=V2.0.5.9\r',
    'persist.hw.cpcomm.libver: 2.0.5.7\r',
    'persist.cpmedia.serv.libver: [V2.0.5.9]\r',
  ].join('\n');
  const { requested } = parseLibverText(text);
  assert.deepEqual(
    requested.map((item) => [item.component, item.version]),
    [
      ['cpbase', '2.0.5.9'],
      ['cpcomm', '2.0.5.7'],
      ['cpmedia', '2.0.5.9'],
    ],
  );
});

test('空值、重复组件、无关属性进 ignored，不污染请求', () => {
  const text = [
    '[persist.hw.cpbase.serv.libver]: []',
    '[persist.hw.cpcomm.serv.libver]: [V2.0.5.7]',
    '[persist.hw.cpcomm.serv.libver]: [V9.9.9]',
    '[ro.build.version]: [13]',
  ].join('\n');
  const { requested, ignored } = parseLibverText(text);
  assert.deepEqual(requested.map((item) => item.component), ['cpcomm']);
  const reasons = ignored.map((item) => item.reason);
  assert.ok(reasons.includes('empty'));
  assert.ok(reasons.includes('not-libver'));
  assert.ok(reasons.includes('duplicate'));
});

test('组件名与版本号归一', () => {
  assert.equal(normalizeVersion('V2.0.5.9'), '2.0.5.9');
  assert.equal(normalizeVersion(' v2.0.5 '), '2.0.5');
  assert.equal(normalizeVersion('[V2.0.5.9]'), '2.0.5.9');
  assert.equal(normalizeVersion('<unknown>'), '');
  assert.equal(normalizeVersion(''), '');
  assert.equal(displayVersion('2.0.5.9'), 'V2.0.5.9');
  assert.equal(normalizeComponent(' CPBase '), 'cpbase');
  assert.equal(normalizeComponent('bad/name'), '');
  assert.equal(componentFromKey('persist.hw.cpbase.serv.libver'), 'cpbase');
  assert.equal(componentFromKey('persist.hw.cputils.libver'), 'cputils');
  assert.equal(componentFromKey('persist.hw.foo.bar.libver'), 'bar');
  assert.equal(componentFromKey('persist.hw.cpbase.version'), '');
});

test('版本比较按数值段，而不是字典序', () => {
  const sorted = ['2.0.5', '2.0.5.10', '2.0.5.9', '2.0.6'].sort(compareVersions);
  assert.deepEqual(sorted, ['2.0.5', '2.0.5.9', '2.0.5.10', '2.0.6']);
  assert.equal(compareVersions('2.0.5.9', '2.0.5.9'), 0);
  assert.equal(compareVersions('V2.0.5.9', '2.0.5.10'), -1);
});

test('路径候选：v 前缀 + 补零变体，且去重有序', () => {
  const candidates = assetCandidates('cpbase', '2.0.5');
  assert.deepEqual(
    candidates.map((item) => `${item.dir}/${item.file}`),
    [
      'v2.0.5/cpbase-v2.0.5.tar.gz',
      '2.0.5/cpbase-2.0.5.tar.gz',
      'v2.0.5.0/cpbase-v2.0.5.0.tar.gz',
      '2.0.5.0/cpbase-2.0.5.0.tar.gz',
    ],
  );
  assert.equal(assetCandidates('cpbase', '2.0.5.9').length, 2, '四段版本不再生成补零候选');
  assert.deepEqual(versionVariants('2.0.5.9.0'), ['2.0.5.9.0', '2.0.5.9']);
  assert.deepEqual(assetCandidates('bad/name', '2.0.5'), []);
  assert.equal(fileNameOf('/cpsdk/cpbase/v2.0.5.9/cpbase-v2.0.5.9.tar.gz'), 'cpbase-v2.0.5.9.tar.gz');
  assert.equal(fileNameOf('/cpsdk/x/../evil.sh'), 'evil.sh');
  assert.equal(fileNameOf('/cpsdk/x/..'), '');
});
