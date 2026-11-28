import type { Slot } from './types'

/**
 * Boxes that are not plain text: a tick, one part of a date, a page
 * number, a picture. The editor and the generation service both work out
 * what such a box prints here -- the same code, so a bulk-generated PDF
 * prints exactly what the editor's download does.
 *
 * A field is kept on the box itself (`Slot.field`) and so saved with the
 * layout: the service reads it from there, and a picture uploaded to an
 * Image box travels with the template.
 */

export const DATE_PARTS = [
  'full', 'long', 'day', 'dayOrdinal', 'month', 'monthNumber', 'monthDay', 'year', 'yearShort',
] as const
export type DatePart = (typeof DATE_PARTS)[number]

/** What a page number box prints: a form's "PAGE _ OF _" is often two boxes, one for each number. */
export const PAGE_NUMBER_PARTS = ['page', 'total', 'pageOfTotal', 'full'] as const
export type PageNumberPart = (typeof PAGE_NUMBER_PARTS)[number]

export type SlotField =
  /** Prints an X when its value is anything but empty or a way of saying no. */
  | { kind: 'tick' }
  /** Prints one part of a date: its own value's, or the box `from` names (a slot id). */
  | { kind: 'date'; part?: DatePart; from?: string }
  /** Prints its page's number, the page count, or both. */
  | { kind: 'pageNumber'; part?: PageNumberPart }
  /** Prints a picture (a PNG or JPEG data URL) fitted inside the box, and no text. */
  | { kind: 'image'; src?: string }

/** What a ticked tick box prints: an X, as Siteline's forms have it. */
export const TICK_MARK = 'X'

/** A tick box's value is on unless it is empty or says no: "", "false", "no", "0", "off", "n". */
export function isTicked(value: string): boolean {
  const text = value.trim().toLowerCase()
  return text !== '' && !['false', 'no', '0', 'off', 'n'].includes(text)
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

/**
 * The calendar day a value names, `YYYY-MM-DD`, or null: `2026-11-20`,
 * `2026-11-20T00:00:00.000Z` (read as written, never moved into a zone)
 * or `11/20/2026`.
 */
export function readDay(value: string): string | null {
  const text = value.trim()
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?=$|T|\s)/.exec(text)
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text)
  const [y, m, d] = iso
    ? [Number(iso[1]), Number(iso[2]), Number(iso[3])]
    : us
      ? [Number(us[3]), Number(us[1]), Number(us[2])]
      : [NaN, NaN, NaN]
  const probe = new Date(Date.UTC(y, m - 1, d))
  if (Number.isNaN(probe.getTime()) || probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return null
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

const ordinal = (n: number) => {
  const tens = n % 100
  if (tens >= 11 && tens <= 13) return `${n}th`
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`
}

/** One part of a calendar day (`YYYY-MM-DD`), as a form prints it. */
export function formatDatePart(day: string, part: DatePart): string {
  const [year = '', month = '', date = ''] = day.split('-')
  const monthName = MONTHS[Number(month) - 1] ?? ''
  const d = Number(date)
  switch (part) {
    case 'full': return `${month}/${date}/${year}`
    case 'long': return `${monthName} ${d}, ${year}`
    case 'day': return String(d)
    case 'dayOrdinal': return ordinal(d)
    case 'month': return monthName
    case 'monthNumber': return month
    case 'monthDay': return `${monthName} ${d}`
    case 'year': return year
    case 'yearShort': return year.slice(2)
  }
}

/** A page number box's text on page `page` (from 1) of `total` printed pages. */
export function pageNumberText(part: PageNumberPart | undefined, page: number, total: number): string {
  switch (part ?? 'page') {
    case 'page': return String(page)
    case 'total': return String(total)
    case 'pageOfTotal': return `${page} of ${total}`
    case 'full': return `Page ${page} of ${total}`
  }
}

/**
 * What a box with a field prints. `own` is its own value; `valueOf` reads
 * another box's (for a date taken `from` it); `where` is its printed page
 * (from 1) and the number of printed pages, for a page number. A date
 * that cannot be read prints as it is; an image prints no text.
 */
export function fieldText(
  field: SlotField,
  own: string,
  valueOf: (id: string) => string | undefined,
  where: { page: number; total: number },
): string {
  switch (field.kind) {
    case 'tick': return isTicked(own) ? TICK_MARK : ''
    case 'pageNumber': return pageNumberText(field.part, where.page, where.total)
    case 'image': return ''
    case 'date': {
      const source = field.from ? (valueOf(field.from) ?? '') : own
      if (!field.part) return source
      const day = readDay(source)
      return day ? formatDatePart(day, field.part) : source
    }
  }
}

/**
 * The slots as they print: every box with a field given its text, once
 * its pages are known (`total` printed pages; a slot's `page` counts
 * them). A date read `from` another box reads that box's value as it was
 * filled in, before any field was applied, from whichever copy of it.
 */
export function resolveFields(slots: readonly Slot[], total: number): Slot[] {
  if (!slots.some((s) => s.field)) return [...slots]
  const base = (id: string) => id.replace(/@\d+$/, '')
  const values = new Map<string, string>()
  for (const slot of slots) if (!values.has(base(slot.id))) values.set(base(slot.id), slot.text)
  const valueOf = (id: string) => values.get(id)
  return slots.map((slot) =>
    slot.field
      ? { ...slot, text: fieldText(slot.field, slot.text, valueOf, { page: slot.page + 1, total }) }
      : slot,
  )
}
