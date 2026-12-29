import { invoke } from '@tauri-apps/api/core';

export type SetupProblem = { text: string; steps: string[] };
export type SetupRow = {
  id: string;
  group: 'needed' | 'good' | 'choice' | 'agent';
  state: 'ok' | 'missing' | 'own' | 'failed' | 'unknown';
  value: unknown;
  files: string[];
  undo: boolean;
  problem: SetupProblem | null;
};
export type SetupSnapshot = {
  version: 1;
  checkedAt: string | number;
  found: Record<'claude' | 'codex' | 'node' | 'trantor' | 'herdr', string | null>;
  rows: SetupRow[];
  changed: { id: string; from: unknown; to: unknown; by?: 'you' | 'update' }[];
};
export type SetupAction = 'fix' | 'allow' | 'undo';
export type SetupChange = Pick<SetupRow, 'id' | 'state' | 'problem'>;
export type SetupCheckApi = {
  check: () => Promise<SetupSnapshot>;
  change: (action: SetupAction, id: string, value?: 'ask' | 'auto') => Promise<SetupChange>;
};
async function command<T>(args: string[]): Promise<T> {
  return JSON.parse(await invoke<string>('setup_doctor', { args }));
}
export const setupCheckApi: SetupCheckApi = {
  check: () => command<SetupSnapshot>(['--setup', '--json']),
  change: (action, id, value) => command<SetupChange>([`--${action}`, id, ...(value ? ['--value', value] : []), '--json']),
};
