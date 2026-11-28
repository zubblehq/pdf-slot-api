import type { SlotField } from './fields'
import type { FontId } from '../fonts/registry'
import type { Align, VerticalAlign } from '../layout/wrap'

/**
 * A colour, **components 0–1**, not 0–255.
 *
 * This is the range `pdf-lib`'s `rgb()` takes, and `render/pdf.ts` passes
 * these values to it verbatim; anything outside 0–1 makes it throw
 * ("`red` must be at least 0 and at most 1"). Browser-side consumers must
 * scale to CSS bytes, which is what `rgbToCss` (document/color.ts) is for --
 * never hand-write the conversion, and never author a palette in byte
 * values.
 */
export type RGB = { r: number; g: number; b: number }
export type PageSize = { width: number; height: number }

export type Slot = {
  id: string
  page: number
  /** Left edge of the box, PDF points, origin bottom-left. */
  x: number
  /** Top edge of the box, PDF points. */
  y: number
  width: number
  /**
   * Minimum box height, PDF points. The box is always at least as tall as
   * its text (see `layoutHeight`); this only makes it taller -- the writing
   * area a user sees in the write step. Absent or 0 = exactly the text's
   * height. The export reads it only to place text that is not
   * top-aligned (see `verticalAlign`); top-aligned text is placed by
   * `x`/`y`/`width` alone.
   */
  height?: number
  text: string
  /**
   * Space kept clear inside the box, PDF points.
   *
   * Text laid out hard against a ruled cell reads as if it is falling out
   * of it. These inset the text without moving the box, so a slot lined
   * up with something printed stays lined up.
   *
   * The two are set apart because a printed form rarely wants the same
   * on both: a cell is usually nudged off the rule to its left by a
   * couple of points and dropped a good deal further from the rule above
   * it. `padding` is what a file saved before that was possible carries,
   * and stands in for either that is not set.
   */
  paddingLeft?: number
  paddingTop?: number
  /** @deprecated Both at once; kept so files saved before the two existed still read. */
  padding?: number
  fontId: FontId
  size: number
  color: RGB
  align: Align
  /**
   * Where the text sits in a box taller than it (`height`). Absent = top,
   * which is how every slot saved before this existed was drawn.
   */
  verticalAlign?: VerticalAlign
  lineHeight: number
  /**
   * Letter spacing (tracking): extra advance after every glyph, PDF
   * points, drawn with PDF's `Tc`. May be negative. Absent or 0 = none,
   * which is every slot saved before this existed. Spaced text is shaped
   * without ligatures -- see `SPACED_TEXT_FEATURES` in layout/metrics.ts.
   */
  letterSpacing?: number
  /**
   * Which copies of its page the box prints on when a table on that page
   * continues onto extra pages (see `planPages`): every copy (absent, so an
   * application number repeats), only the first, or only the last (a grand
   * total, a signature). On a page that is never copied it makes no
   * difference.
   */
  showOn?: ShowOn
  /**
   * What kind of box it is beyond text: a tick, a date part, a page
   * number, a picture (document/fields.ts). Absent = plain text, which is
   * every slot saved before fields existed. Its text is worked out by
   * `resolveFields` before a render; a picture is drawn by the renderer.
   */
  field?: SlotField
  /**
   * A colour behind the box, covering what is printed under it. Saved with
   * the layout so the slot service paints it too (`slotPaints`); the
   * renderer itself paints only what it is handed as `paints`.
   */
  fill?: RGB
}

export const SHOW_ON = ['every', 'first', 'last'] as const
export type ShowOn = (typeof SHOW_ON)[number]

export type EditorDocument = {
  id: string
  /** Always a PDF by this point, whatever the user uploaded. */
  source: Uint8Array
  pages: PageSize[]
}

export class InvalidPdfError extends Error {
  constructor() {
    super('This file is not a readable PDF.')
    this.name = 'InvalidPdfError'
  }
}

export class EncryptedPdfError extends Error {
  constructor() {
    super('This PDF is password-protected and cannot be edited.')
    this.name = 'EncryptedPdfError'
  }
}
