export const LONG_NAME_FIXTURES = {
  project: "trantor-desktop-with-a-project-name-that-overflows-the-available-rail-width",
  seat: "kimi-1234567890-with-a-seat-name-that-overflows-the-available-tab-width",
  branch: "seat/kimi-1234567890/long-name-overflow-and-truncation-regression-coverage",
  machine: "linuxbox-with-a-machine-name-that-overflows-the-available-popover-width",
  card: "Keep long project, seat, branch, machine and card names readable without wrapping into neighbouring controls",
  counts: { needsYou: 123456, drillOwed: 654321, waiting: 123456, ahead: 123456 },
} as const;
