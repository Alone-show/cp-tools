import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readBundledSkill as readSkillFile } from '../shared/skill.js';
import { createSkillGate, withSkillScope } from '../shared/skill-gate.js';
import { registerEntryCommand } from '../shared/entry.js';
import { TOOL_FACTORIES } from './tools.js';

/**
 * CP SDK 版本查找与下载 — Nexus（nexus.cpinnov.run）上的 cpbase / cpcomm / cpmedia / cputils。
 *
 * 运行时命令 `/cpsdk`，正文在 skills/cpsdk/SKILL.md。
 * 典型链路：设备 `getprop | grep libver` → 解析 4 个版本 → 定位制品 → 下载 + sha256 校验。
 */

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_FILE = path.join(PLUGIN_DIR, 'skills', 'cpsdk', 'SKILL.md');

/** 工具描述前置的作用边界（模型可见）。 */
const CPSDK_SCOPE =
  '【cpsdk 技能】只做 Nexus 上 CP SDK 的查找与下载：默认落 ~/Downloads、带 sha256 校验；不刷机、不出 U 盘包、不改设备、不猜版本。';

export function readBundledSkill() {
  return readSkillFile(SKILL_FILE);
}

export const name = 'cp-sdk';
export const inject = ['tools', 'skills'];

export function apply(ctx) {
  // 先解析 skill：解析失败就让插件行显式失败，避免留下永远不可见的工具。
  const skill = readBundledSkill();
  // 工具只在加载过 cpsdk skill 之后才可见（见 shared/skill-gate.js）。
  const gate = createSkillGate(ctx, ['cpsdk']);
  const when = gate.when('cpsdk');
  for (const factory of TOOL_FACTORIES) {
    ctx.effect(() => ctx.tools.register(withSkillScope(factory(), CPSDK_SCOPE), { when }));
  }
  ctx.effect(() => ctx.skills.register(skill));

  registerEntryCommand(ctx, {
    name: 'cpsdk',
    skill: 'cpsdk',
    definition: skill,
    description: 'CP SDK 版本查找与下载：设备 libver → Nexus 制品 → 下载并校验（默认 ~/Downloads）',
    hint: 'getprop 原文 / cpbase=2.0.5.9',
    defaultQuery:
      '先看设备上报的 libver（或等我贴 getprop 原文），把 cpbase / cpcomm / cpmedia / cputils 的版本解析出来，'
      + '定位 Nexus 制品并下载到默认目录，最后给出文件、体积与 sha256 校验结果。',
    gate,
  });
}

/** 供离线冒烟测试使用。 */
export const __internals = { PLUGIN_DIR, SKILL_FILE, readBundledSkill, TOOL_FACTORIES };
