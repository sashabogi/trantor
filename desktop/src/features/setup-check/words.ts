import words from '../../../../lib/setup-check/words.json';

type RowWords = { title: string; description: string; action: string; details: { label: string; text: string }[]; files: string[]; filesNote?: string; riskSummary?: string };
const rows: Record<string, RowWords> = words.rows;
export const setupGroups = words.groups;
export const ownWords = words.own;
export const codexOnlyWords = words.codexOnly;
export function setupWords(id: string) {
  const row = rows[id];
  return {
    title: row?.title ?? id,
    summary: row?.description ?? 'Check this item before making a change.',
    action: row?.action ?? 'Add',
    details: row?.details.map(({ label, text }): [string, string] => [label, text]) ?? [],
    risk: row?.riskSummary?.replace(/^The risk: /, '') ?? row?.details.find(item => item.label === 'The risk')?.text,
    fileNote: row?.filesNote ?? '',
  };
}
