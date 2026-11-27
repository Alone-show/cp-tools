/**
 * DSH home 与 cp-tools 全局状态目录。
 *
 * 跨工作区的状态（BPMS 配置、工单监控订阅）放在 `$DSH_HOME/cp-tools`，
 * 不跟随会话工作区移动；工作区私有的 TB 数据（`.tbfw`）仍由 data-dir.js 解析。
 */
import os from 'node:os';
import path from 'node:path';

function expandHome(value) {
  const raw = String(value ?? '').trim();
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

export const DSH_HOME = path.resolve(
  expandHome(process.env.DSH_HOME || path.join(os.homedir(), '.dsh')),
);

export const CP_TOOLS_STATE_DIR = path.join(DSH_HOME, 'cp-tools');

/** `$DSH_HOME/cp-tools/<...parts>` 的绝对路径。 */
export function cpToolsStateDir(...parts) {
  return path.join(CP_TOOLS_STATE_DIR, ...parts);
}
