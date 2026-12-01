// 离线冒烟：确认 /cpsdk 只负责 SDK 查找与下载，skill / 工具 / 命令注册正确。
process.env.CP_TOOLS_SKILL_GATE = 'on';
import assert from 'node:assert/strict';
import path from 'node:path';

import { apply, __internals } from '../../src/cpsdk/index.js';

const { readBundledSkill, SKILL_FILE } = __internals;

const skill = readBundledSkill();
assert.equal(skill.name, 'cpsdk');
assert.equal(skill.invocation.modelInvocable, true, '模型目录里应能看到 cpsdk skill');
assert.equal(skill.invocation.userInvocable, false, '命令入口的 skill 不出现在 / 手势菜单');
assert.equal(skill.source, 'runtime');
assert.equal(skill.path, SKILL_FILE);
assert.equal(skill.resourceBase.path, path.dirname(SKILL_FILE));
assert.ok(skill.content.trimStart().startsWith('# CP SDK 按版本找包'), 'frontmatter 不应进入正文');
assert.ok(skill.content.includes('/cpsdk'), '正文说明 /cpsdk 是显式入口');
assert.ok(skill.content.includes('/flash') && skill.content.includes('/cpservice') && skill.content.includes('/firmware'));
assert.ok(skill.content.includes('不要自动换版本'), 'skill 必须钉死「版本不存在不猜」');
assert.ok(skill.content.includes('MANIFEST.txt'), 'skill 应说明交付清单');

const tools = [];
const commands = [];
const ctx = {
  logger: { warn() {} },
  get: () => undefined,
  effect: (fn) => {
    fn();
    return () => {};
  },
  on: () => () => {},
  inject: (deps, callback) =>
    callback({
      commands: { register: (definition) => (commands.push(definition), () => {}) },
      effect: (fn) => {
        fn();
        return () => {};
      },
    }),
  tools: {
    register(definition, options) {
      tools.push({ ...definition, __when: options?.when });
      return () => {};
    },
  },
  skills: { register: () => () => {} },
};

apply(ctx);

assert.equal(tools.length, 3, '应注册 cpsdk_find / cpsdk_versions / cpsdk_download 三个工具');
assert.deepEqual(tools.map((item) => item.name).sort(), ['cpsdk_download', 'cpsdk_find', 'cpsdk_versions']);
for (const tool of tools) {
  assert.equal(typeof tool.execute, 'function', `${tool.name}.execute`);
  assert.equal(typeof tool.__when, 'function', `${tool.name} 需要 skill 激活门`);
  assert.ok(tool.description.startsWith('【cpsdk 技能】'), `${tool.name} description 缺作用边界`);
  assert.equal(tool.parameters.type, 'object');
  assert.equal(typeof tool.output?.render, 'function', `${tool.name} 缺 output.render`);
  assert.equal(await tool.__when({ agent: {} }), false, `${tool.name} 未加载 skill 时不应可见`);
}

assert.equal(commands.length, 1);
assert.equal(commands[0].name, 'cpsdk');
assert.equal(typeof commands[0].handler, 'function');

// 工具参数与展示文案的关键字段
const download = tools.find((item) => item.name === 'cpsdk_download');
assert.deepEqual(Object.keys(download.parameters.properties).sort(), [
  'components',
  'dir',
  'dryRun',
  'force',
  'getprop',
  'versions',
  'withDeb',
]);
const versions = tools.find((item) => item.name === 'cpsdk_versions');
assert.deepEqual(Object.keys(versions.parameters.properties).sort(), ['components', 'limit', 'refresh']);
const find = tools.find((item) => item.name === 'cpsdk_find');
assert.deepEqual(Object.keys(find.parameters.properties).sort(), [
  'component',
  'components',
  'getprop',
  'suggest',
  'version',
  'versions',
]);

console.log('ok  /cpsdk 注册契约');
