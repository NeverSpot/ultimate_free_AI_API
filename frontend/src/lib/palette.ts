/**
 * The social card's palette.
 *
 * `app/opengraph-image.tsx` renders with satori, outside the stylesheet, where a
 * CSS custom property resolves to nothing. These are the same values as the
 * `@theme` block in `src/app/globals.css`, and `unit/palette.spec.ts` fails if the
 * two ever drift, so the palette still has one contract.
 */
export const PALETTE = {
  /** --color-slate-950 */
  ground: '#02090b',
  /** --color-slate-100 */
  ink: '#e6e6e6',
  /** --color-slate-400 */
  muted: '#9aa6aa',
  /** --color-copper */
  copper: '#b87333',
} as const;
