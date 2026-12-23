// Numbered steps for stored data. A step that has shipped is never edited or renumbered: add a new one.

export function latestVersion(steps) {
  steps.forEach((step, i) => {
    if (step.version !== i + 1) throw new Error(`step "${step.name}" must be number ${i + 1}, not ${step.version}`);
  });
  return steps.length;
}

export function pendingSteps(steps, found, what) {
  const known = latestVersion(steps);
  if (!Number.isInteger(found) || found < 0) {
    throw new Error(`${what} has a version this Trantor cannot read (${found}). Nothing was changed.`);
  }
  if (found > known) {
    throw new Error(`${what} is at version ${found}, but this Trantor only knows version ${known}. Update Trantor, then start it again. Nothing was changed.`);
  }
  return steps.slice(found);
}
