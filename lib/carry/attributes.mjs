// #17754: inspect attributes without executing a clean or smudge command.
import { bytes, gitList } from './git.mjs';

export function attributes(ctx, root, paths, env = {}, cachedOnly = false) {
  const result = new Map();
  if (!paths.length) return result;
  for (const flags of cachedOnly ? [['--cached']] : [[], ['--cached']]) {
    const rows = gitList(ctx, root, ['check-attr', ...flags, '-z', '--stdin', 'filter', 'working-tree-encoding', 'text', 'eol'], {
      env, input: bytes(paths.join('\0') + '\0'),
    });
    for (let i = 0; i < rows.length; i += 3) {
      const [path, name, value] = rows.slice(i, i + 3);
      const entry = result.get(path) ?? {};
      if (value !== 'unspecified') entry[name] = value;
      result.set(path, entry);
    }
  }
  return result;
}
export const filtered = attr => ['filter', 'working-tree-encoding'].some(key => attr?.[key] && attr[key] !== 'unset');
export function toGit(data, attr, auto = 'false') {
  const text = data.toString('latin1');
  const enabled = attr?.text !== 'unset' && (attr?.eol || attr?.text === 'set' || (!data.includes(0) && (attr?.text === 'auto' || auto !== 'false')));
  return enabled ? Buffer.from(text.replace(/\r\n/g, '\n'), 'latin1') : data;
}
export function toWork(data, attr, auto = 'false', eol = 'native') {
  if (attr?.text === 'unset' || data.includes(0)) return data;
  const crlf = attr?.eol === 'crlf' || (!attr?.eol && (auto === 'true' || (auto !== 'input' && attr?.text && eol === 'crlf')));
  return crlf ? Buffer.from(data.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1') : data;
}
