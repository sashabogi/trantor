// What a new session hears about Live items that an earlier one left open.
const MOST = 10;
const clock = at => new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
/** An orchestrator may finish every item of its project, anyone else only their own. */
export function openLiveBlock(items, { session, orchestrator }) {
  const open = items.filter(item => item.state === 'running' && (orchestrator || item.by === session));
  if (!open.length) return '';
  const lines = open.slice(0, MOST).map(item => `- "${String(item.title).replace(/\s+/g, ' ').slice(0, 80)}" by ${item.by}, last news ${clock(item.updatedAt)}: trantor live done --id ${item.id}`);
  if (open.length > MOST) lines.push(`- and ${open.length - MOST} more: trantor live show`);
  return `<trantor-live-open>\nLive items still shown as being made. Nothing closes them for you. Finish the ones that are over with the command in their line (or \`trantor live stop "why" --id ID\` if the work broke off), and leave the ones still being worked on.\n${lines.join('\n')}\n</trantor-live-open>\n`;
}
