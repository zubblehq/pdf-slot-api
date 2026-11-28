import { continuedFootMargin, continuedTable, filledTable, planTablePages, tableFootMargin, tableCellValues, tableCells, tableContinues, tablePageItem } from './table'
import { continueTables, type PagePlan, type TableRun, type TemplateLayout } from './template'
import type { Slot } from './types'

/**
 * One record of a data file: text under a slot's name, a list of rows
 * under a table's name.
 *
 * Declared here rather than imported from the contracts package, which
 * depends on this one: it is the same shape, and the contract's schema is
 * what checks a record really has it.
 */
export type RecordValue = string | Record<string, string>[]
export type DataRecord = Record<string, RecordValue>

/**
 * A record, turned into the text of this file's boxes -- keyed by slot id,
 * which is what the renderer and the overlay both want.
 *
 * Whatever the record and the file have in common is filled in and the
 * rest is left alone, in both directions: a name the file does not have
 * fills nothing, and a slot or table the record does not mention is left
 * out of the result rather than blanked, so a caller can decide for
 * itself whether those keep what they had.
 *
 * Shared by the generation job and the editor's preview of a record on
 * purpose: they must agree to the letter, or what is previewed is not
 * what is generated.
 */
export function recordToValues(layout: TemplateLayout, record: DataRecord): Record<string, string> {
  const values: Record<string, string> = {}
  for (const slot of layout.slots) {
    const text = record[slot.name]
    // A list under a slot's name is rows meant for a table; it is not text
    // and there is nothing sensible to print, so it is passed over here
    // and reported by the check made before a job is ever submitted.
    if (typeof text === 'string' && text !== '') values[slot.id] = text
  }
  for (const table of layout.tables ?? []) {
    const rows = record[table.name]
    if (!Array.isArray(rows)) continue
    Object.assign(values, tableCellValues(table, rows).values)
  }
  return values
}

/**
 * A record's boxes spread over the pages it needs: a table set to continue
 * (`overflow: 'continue'`) whose rows do not fit prints the rest on copies
 * of its page (see `planTablePages`), and the boxes around it follow their
 * `showOn`. `slots` is the record already poured into the file
 * (`recordToValues` then `toSlots`); a record with nothing to continue
 * comes back as it is, on the pages it was.
 *
 * A table filled from a data file has no header or footer rows of its
 * own: every row takes an item.
 */
export function recordPages(
  layout: TemplateLayout,
  record: DataRecord,
  slots: readonly Slot[],
  pageCount: number,
): { plan: PagePlan; slots: Slot[] } {
  const runs: TableRun[] = []
  for (const table of layout.tables ?? []) {
    if (!tableContinues(table)) continue
    const rows = record[table.name]
    if (!Array.isArray(rows)) continue
    // Every page it prints on is filled down the page, clear of any box
    // below the table: its own as sized there, each continued page as
    // moved or sized there.
    const others = layout.tables ?? []
    const first = filledTable(table, false, tableFootMargin(table, slots, undefined, others))
    const later = (copy: number) =>
      continuedTable(table, copy, false, continuedFootMargin(table, copy, slots, others))
    const pages = planTablePages(rows.length, {
      rows: first.rowHeights.length,
      continuationRows: (copy) => later(copy).rowHeights.length,
    })
    if (pages.length <= 1 && first.rowHeights.length === table.rowHeights.length) continue
    runs.push({
      table,
      pages: pages.map((page, index) =>
        tableCells(index === 0 ? first : later(index)).map((cell) => {
          const [rowText = '', key = ''] = cell.id.slice(table.id.length + 1).split(':')
          const item = tablePageItem(page, Number(rowText))
          const column = table.columns.find((c) => c.key === key)
          const text = item === null || !column ? '' : (rows[item]?.[column.name] ?? '')
          return { ...cell, text }
        }),
      ),
    })
  }
  return continueTables(slots, pageCount, runs)
}
