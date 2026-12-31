import { join, resolve, relative, sep } from 'node:path';

const inside = (path, root) => path === root || path.startsWith(root + sep);
// A tracked source must survive outside the folder being removed, in this worktree.
// Compare bytes, not names or timestamps; unreadable or changing files are not proof.
export function copiedFileCheck(d, item) {
  let files;
  const worktree = item.worktree || d.scope || (item.project && item.seat
    ? join(d.worktreesRoot || join(d.home, '.agent-bus', 'worktrees'), item.project, item.seat) : null);
  const deadline = Date.now() + 5000;
  return path => {
    if (!worktree || !inside(resolve(item.path), resolve(worktree)) || !d.exec || Date.now() >= deadline) return false;
    try {
      if (!files) {
        const result = d.exec('git', ['-C', worktree, 'ls-files', '-z']);
        if (result.status !== 0) return false;
        files = new Map();
        let seen = 0;
        for (const name of String(result.stdout).split('\0').filter(Boolean)) {
          if (++seen > (d.entryBudget || 400000) || Date.now() >= deadline) return false;
          const source = resolve(worktree, name);
          if (!inside(source, resolve(worktree)) || inside(source, resolve(item.path))) continue;
          try {
            if (d.fs.realpathSync(source) !== source) continue;
            const stat = d.fs.lstatSync(source);
            if (!stat.isFile()) continue;
            if (!files.has(stat.size)) files.set(stat.size, []);
            files.get(stat.size).push(source);
          } catch {}
        }
      }
      const size = d.fs.lstatSync(path).size;
      for (const source of files.get(size) || []) {
        if (relative(worktree, source).startsWith('..' + sep)) continue;
        if (sameBytes(d.fs, path, source, deadline)) return true;
      }
    } catch {}
    return false;
  };
}
function sameBytes(fs, path, source, deadline) {
  const opened = [];
  try {
    const a = fs.openSync(path, 'r'); opened.push(a);
    const b = fs.openSync(source, 'r'); opened.push(b);
    const before = [fs.fstatSync(a), fs.fstatSync(b)];
    if (!before.every(stat => stat.isFile()) || before[0].size !== before[1].size) return false;
    const left = Buffer.allocUnsafe(65536), right = Buffer.allocUnsafe(65536);
    for (let offset = 0; offset < before[0].size;) {
      if (Date.now() >= deadline) return false;
      const count = Math.min(left.length, before[0].size - offset);
      const n = fs.readSync(a, left, 0, count, offset), m = fs.readSync(b, right, 0, count, offset);
      if (n !== count || m !== count || !left.subarray(0, n).equals(right.subarray(0, m))) return false;
      offset += n;
    }
    return opened.every((fd, i) => {
      const after = fs.fstatSync(fd);
      return after.size === before[i].size && after.mtimeMs === before[i].mtimeMs && after.ctimeMs === before[i].ctimeMs;
    });
  } catch { return false; }
  finally { for (const fd of opened) { try { fs.closeSync(fd); } catch {} } }
}
