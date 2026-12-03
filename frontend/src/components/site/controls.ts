/**
 * The one control contract both app screens share. Pure module, no JSX: the
 * class strings name selectors that globals.css declares inside
 * `@layer components`, so a screen never re-types one and never drifts.
 */

export const BUTTON = 'h-btn h-btn--primary';
export const BUTTON_QUIET = 'h-btn h-btn--quiet';
export const FIELD = 'h-field';
export const ALERT_ERROR = 'h-alert h-alert--error';
export const ALERT_OK = 'h-alert h-alert--ok';

export type ControlState = 'rest' | 'loading' | 'error' | 'success';

/** The label each state falls back to when the caller has nothing better. */
const DEFAULT_LABEL: Record<ControlState, string> = {
  rest: '',
  loading: 'Working',
  error: 'Failed',
  success: 'Saved',
};

/** A label longer than this stops being read out as a label. */
const MAX_LABEL = 120;

/** One line, no runs of whitespace, no padding. */
function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The sentence a screen reader and the visible label both use. One function so
 * the spoken text and the printed text cannot disagree.
 */
export function describeState(state: ControlState, detail?: string): string {
  const text = normalize(detail ?? DEFAULT_LABEL[state]);
  return text.length > MAX_LABEL ? text.slice(0, MAX_LABEL).trimEnd() : text;
}
