// Shared with the cargo/package gate; the hook only advises and never executes.
export const LIGHT_PACKAGE_COMMANDS = new Set(['--version', '-v', '--help', '-h', 'help', 'config', 'list', 'ls', 'view', 'info', 'why', 'outdated', 'root', 'bin']);
export const heavyCargo = args => args.includes('build') || args.includes('test');
export function heavyCommand(command) {
  if (/\b(?:trantor\s+run|ssh)\b/.test(command)) return false;
  return String(command).split(/&&|\|\||;|\n/).some(segment => {
    const words = segment.trim().split(/\s+/);
    if (/^(?:echo|printf|cat|rg|grep)\b/.test(segment.trim())) return false;
    return words.some((w, i) => {
      const tool = w.split('/').at(-1);
      if (['xcodebuild', 'blender', 'vitest', 'jest', 'playwright'].includes(tool)) return !words.includes('--version') && !words.includes('--help');
      if (tool === 'cargo') return heavyCargo(words.slice(i + 1));
      if (['npm', 'pnpm', 'yarn', 'bun'].includes(tool)) return ['test', 'build', 'run', 'exec'].includes(words[i + 1]) && !LIGHT_PACKAGE_COMMANDS.has(words[i + 2]);
      return tool === 'node' && words.includes('--test');
    });
  });
}
