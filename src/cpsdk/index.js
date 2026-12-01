import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readBundledSkill as readSkillFile } from '../shared/skill.js';
import { createSkillGate, withSkillScope } from '../shared/skill-gate.js';
import { registerEntryCommand } from '../shared/entry.js';
import { TOOL_FACTORIES } from './tools.js';

/**
 * CP SDK 按版本找包 — Nexus（nexus.cpinnov.run）上的 cpbase / cpcomm / cpmedia / cputils。
 *
 * 运行时命令 `/cpsdk`，正文在 skills/cpsdk/SKILL.md。
 * 主功能：设备 `getprop | grep libver` → 解析版本 → 返回包直链（cpsdk_find，不落盘）；
 * 用户要文件时才 cpsdk_download 下载 + sha256 校验。
 */

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_FILE = path.join(PLUGIN_DIR, 'skills', 'cpsdk', 'SKILL.md');

/** 工具描述前置的作用边界（模型可见）。 */
const CPSDK_SCOPE =
  '【cpsdk 技能】主功能是按版本找 Nexus 上的 CP SDK 包（给直链，不落盘）；只有明确要文件才下载到 ~/Downloads 并校验。不刷机、不出 U 盘包、不改设备、不猜版本。';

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
    description: 'CP SDK 按版本找包：设备 libver → Nexus 直链（要文件时再下载）',
    hint: 'getprop 原文 / cpbase=2.0.5.9',
    defaultQuery:
      '先用 cpsdk_find 把设备上报的 libver（或我贴的 getprop 原文）解析成 Nexus 上的包，'
      + '给出每个包的文件名、直链、体积与 sha256；我先看链接，需要落盘时再让你下载。',
    gate,
  });
}

/** 供离线冒烟测试使用。 */
export const __internals = { PLUGIN_DIR, SKILL_FILE, readBundledSkill, TOOL_FACTORIES };
