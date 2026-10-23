/**
 * The owner console's shared primitives (docs/admin-audit/05-synthesis.md §3).
 * Import from here; never re-implement one of these in a page or tab —
 * tests/admin-primitives.test.js fails when a local copy reappears.
 */

export { Panel, ReadStamp, FailedState, CannotTellState, VerifiedEmpty, panelStateOf, type PanelState } from "./Panel";
export { useAdminFetch, type ReadView, type OkRead } from "./useAdminFetch";
export { Mark, MarkSprite, StatusLabel } from "./Mark";
export { MARKS, MARK_KINDS, MARK_RANK, worstMark, isMarkKind, type MarkKind } from "./marks";
export { RelativeTime } from "./RelativeTime";
export { CopyId, CopyButton } from "./CopyId";
export { Stat, StatStrip, type StatState } from "./Stat";
export { useNow } from "./useNow";
export { VerdictHeadline } from "./VerdictHeadline";
export { NextActions } from "./NextActions";
