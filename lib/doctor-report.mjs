export function createDoctorReport() {
  const report = { ok: [], issues: [], optional: [], notSetUp: [], notes: [], sections: [] };
  let current = '';
  const add = (kind, message, fix) => {
    const row = { section: current, message };
    if (fix) row.fix = fix;
    report[kind].push(row);
  };
  return { report, section(name) { current = name; report.sections.push(name); },
    ok: message => add('ok', message), note: message => add('notes', message),
    warn: (message, fix) => add('issues', message, fix), optional: (message, fix) => add('optional', message, fix),
    notSetUp: (message, fix) => add('notSetUp', message, fix),
  };
}
export function renderDoctorReport(report) {
  const lines = ['TRANTOR DOCTOR'];
  for (const [title, key] of [['Needs fixing', 'issues'], ['Optional', 'optional'], ['Not set up', 'notSetUp']]) {
    lines.push('', `${title} (${report[key].length})`);
    for (const row of report[key]) {
      lines.push(`  ${row.section}: ${row.message}`);
      if (row.fix) lines.push(`    → ${row.fix}`);
    }
  }
  for (const [label, rows] of [['Working', report.ok], ['Notes', report.notes]]) {
    if (rows.length) lines.push('', label, ...rows.map(row => `  ${row.message}`));
  }
  return lines.join('\n');
}
