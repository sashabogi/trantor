// Numbered steps for stored data. A step that has shipped is never edited or renumbered: add a new one.
// `readableFrom` is the lowest version of code that still reads the data after the step. A pure
// addition repeats the number of the step before it; a step that breaks older code names its own.

export function latestVersion(steps) {
  let floor = 1;
  steps.forEach((step, i) => {
    if (step.version !== i + 1) throw new Error(`step "${step.name}" must be number ${i + 1}, not ${step.version}`);
    if (!Number.isInteger(step.readableFrom) || step.readableFrom < floor || step.readableFrom > step.version) {
      throw new Error(`step "${step.name}" must say from which version it is readable, ${floor} to ${step.version}`);
    }
    floor = step.readableFrom;
  });
  return steps.length;
}

export const readableFrom = (steps, version) => steps[version - 1]?.readableFrom ?? 0;

export function pendingSteps(steps, found, what) {
  const known = latestVersion(steps);
  const { version } = found;
  if (!Number.isInteger(version) || version < 0) {
    throw new Error(`${what} has a version this Trantor cannot read (${version}). Nothing was changed.`);
  }
  if (version > known && !(found.readableFrom <= known)) {
    throw new Error(`${what} is at version ${version}, but this Trantor only knows version ${known}. Update Trantor, then start it again. Nothing was changed.`);
  }
  return steps.slice(version);
}
