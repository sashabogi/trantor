// What a 2.0 screen owner imports from the foundations, one line each (#v2-F).
export type { ScreenProps, Navigate } from "./routes"; // the props every screen receives, and where it can navigate
export { Avatar } from "./ui/Avatar"; // seat monogram in its seat colour, optional presence dot
export { ProjectTile } from "./ui/ProjectTile"; // project monogram tile with its gradient, optional corner dot
export { Chip, type ChipTone } from "./ui/Chip"; // small status label: neutral, ok, warn, bad, info
export { Button } from "./ui/Button"; // text button: primary, secondary, quiet, danger, danger-confirm; disabledReason explains itself
export { StatusGlyph, type StatusGlyphKind } from "./ui/StatusGlyph"; // colour plus glyph for working, needs-you, done, failed and idle
export { IconButton } from "./ui/IconButton"; // icon-only button; label and title are required
export { Checkbox } from "./ui/Checkbox"; // native keyboard semantics, token-coloured check styling
export { Seg } from "./ui/Seg"; // segmented control (mode switch, view toggles)
export { Section } from "./ui/Section"; // titled panel card with optional sub line and actions
export { PageHeader } from "./ui/PageHeader";
export { Composer2 } from "./ui/Composer2"; // the 2.0 message composer; its chips open menus built from Choice lists
export { seatLabel, seatAgent, modelHue, PRESENCE_LABEL } from "./ui/identity"; // naming and colour helpers behind the primitives
export { NotWired } from "./shell/ClassicLenses"; // the honest "not wired yet" state with the artboard's label

export { InteractiveChip } from "./ui/InteractiveChip";
export { Tooltip } from "./ui/Tooltip";
export { Tabs, type TabsProps, type TabSpec } from "./ui/Tabs";
export { Toggle } from "./ui/Toggle";
export { Select } from "./ui/Select";
export { Ring } from "./ui/Ring";
export { mountAppearance, useAppearance, setAppearance, getAppearance, subscribeAppearance, observeMotionVisibility } from "./ui/appearance";
export type { Appearance, AppearancePreferences, Density, Vitality } from "./ui/appearance";
export type { ButtonProps, ButtonVariant, ControlSize, DisabledReasonPlacement } from "./ui/Button";
