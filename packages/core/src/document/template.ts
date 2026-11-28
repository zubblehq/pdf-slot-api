import type { PageSize, Slot } from './types'
import { tableCells, tableIdOfCell, type TemplateTable } from './table'

/** Hex SHA-256 of the uploaded PDF's bytes: how a file is recognised on re-upload. */
export type FileId = string

/**
 * A slot as saved with a file's layout (step 1): everything about a `Slot`
 * except its text, plus the name shown in the side panel and its position
 * there. The editor itself never sees names -- it works on `Slot[]`, and
 * the conversions below run at the persistence boundary.
 */
export type TemplateSlot = Omit<Slot, 'text'> & { name: string; order: number }

/**
 * A file's layout: the slots placed on it by hand, plus any table row
 * slots (see table.ts), whose cells are worked out from the table rather
 * than listed one by one. `slots` never contains a table's cells.
 */
export type TemplateLayout = {
  fileId: FileId
  slots: TemplateSlot[]
  /** Absent on layouts saved before tables existed. */
  tables?: TemplateTable[]
  updatedAt: string
}

/** What was written into the slots (step 2), keyed by slot id. Empty text is not stored. */
export type TemplateValues = { fileId: FileId; values: Record<string, string>; updatedAt: string }

export type StoredFile = {
  fileId: FileId
  name: string
  source: Uint8Array
  pages: PageSize[]
  createdAt: string
}

/**
 * The editor's slot list: the hand-placed ones, then every table's cells,
 * each carrying whatever was last written into it. A cell is an ordinary
 * slot from here on -- the editor moves and the renderer draws all of
 * them the same way.
 */
export function toSlots(layout: TemplateLayout, values?: TemplateValues | null): Slot[] {
  const placed = [...layout.slots]
    .sort((a, b) => a.order - b.order)
    .map(({ name: _name, order: _order, ...slot }) => slot)
  const cells = (layout.tables ?? []).flatMap((table) => tableCells(table))
  return [...placed, ...cells].map((slot) => ({ ...slot, text: values?.values[slot.id] ?? '' }))
}

/**
 * The layout to save. A table's cells are dropped on the way out: they
 * are derived from the table and writing them down as well would leave
 * two copies of the same geometry to drift apart.
 */
export function toLayout(
  fileId: FileId,
  slots: Slot[],
  names: Record<string, string>,
  updatedAt: string,
  tables: TemplateTable[] = [],
): TemplateLayout {
  const placed = slots.filter((slot) => tableIdOfCell(slot.id) === null)
  return {
    fileId,
    updatedAt,
    ...(tables.length > 0 ? { tables } : {}),
    slots: placed.map(({ text: _text, ...slot }, index) => ({
      ...slot,
      name: names[slot.id] ?? `Slot ${index + 1}`,
      order: index,
    })),
  }
}

export function toValues(fileId: FileId, slots: Slot[], updatedAt: string): TemplateValues {
  const values: Record<string, string> = {}
  for (const slot of slots) if (slot.text !== '') values[slot.id] = slot.text
  return { fileId, values, updatedAt }
}

/**
 * Which page of the source each page of the output is, and where each
 * source page's copies start. A page with a table that continues is
 * printed more than once, each copy straight after the one before, and
 * every page after it moves down by the copies added.
 */
export type PagePlan = {
  /** The source page each output page is printed from, in output order. */
  pageOrder: number[]
  /** The output index of each source page's first copy. */
  starts: number[]
}

/** The page plan for a document of `pageCount` pages, `copies[page]` copies of each (absent = 1). */
export function planPages(pageCount: number, copies: Readonly<Record<number, number>> = {}): PagePlan {
  const pageOrder: number[] = []
  const starts: number[] = []
  for (let page = 0; page < pageCount; page++) {
    starts.push(pageOrder.length)
    const times = Math.max(1, Math.floor(copies[page] ?? 1))
    for (let i = 0; i < times; i++) pageOrder.push(page)
  }
  return { pageOrder, starts }
}

/** How many times a source page prints. */
export function pageCopies(plan: PagePlan, page: number): number {
  const start = plan.starts[page]
  if (start === undefined) return 0
  return (plan.starts[page + 1] ?? plan.pageOrder.length) - start
}

/** The output page of a source page's `copy`-th copy (0 = the page itself). */
export function outputPage(plan: PagePlan, page: number, copy = 0): number {
  return (plan.starts[page] ?? page) + copy
}

/**
 * A copy's id: the original's for the first copy, so a page that is not
 * copied keeps every id it had, and a suffix for the rest, so no two
 * boxes in one render share an id.
 */
export function copyId(id: string, copy: number): string {
  return copy === 0 ? id : `${id}@${copy + 1}`
}

/**
 * The boxes moved onto the pages a plan prints: each onto its page's new
 * place, and onto the copies its `showOn` asks for -- every copy, the
 * first, or the last.
 */
export function spreadSlots(slots: readonly Slot[], plan: PagePlan): Slot[] {
  const out: Slot[] = []
  for (const slot of slots) {
    const copies = pageCopies(plan, slot.page)
    if (copies === 0) {
      out.push(slot)
      continue
    }
    const showOn = slot.showOn ?? 'every'
    for (let copy = 0; copy < copies; copy++) {
      if (showOn === 'first' && copy !== 0) continue
      if (showOn === 'last' && copy !== copies - 1) continue
      out.push({ ...slot, id: copyId(slot.id, copy), page: outputPage(plan, slot.page, copy) })
    }
  }
  return out
}

/** One table's cells for each page it prints on, first page first. */
export type TableRun = { table: Pick<TemplateTable, 'id' | 'page'>; pages: Slot[][] }

/**
 * A document with tables that continue: the plan of which pages print,
 * and every box placed on it. The cells of each run's table are taken out
 * of `slots` and replaced by the run's own, page by page; everything else
 * is spread over the copies (`spreadSlots`). With no run longer than one
 * page the plan is the document as it is and the boxes come back as given.
 */
export function continueTables(
  slots: readonly Slot[],
  pageCount: number,
  runs: readonly TableRun[],
): { plan: PagePlan; slots: Slot[] } {
  // One table per page continues: the first that needs to. Any other on
  // that page prints on its own page as a table that does not continue,
  // its leftover rows left off, rather than failing the whole document.
  const copies: Record<number, number> = {}
  const continued = new Set<string>()
  for (const run of runs) {
    if (run.pages.length <= 1 || copies[run.table.page] !== undefined) continue
    copies[run.table.page] = run.pages.length
    continued.add(run.table.id)
  }
  const plan = planPages(pageCount, copies)
  if (runs.length === 0) return { plan, slots: [...slots] }

  // Every run's cells are placed from the run: a table that continues on
  // every copy, any other only on its own page's first copy.
  const ran = new Set(runs.map((run) => run.table.id))
  // Another table's cells print once, on its page's first copy: a totals
  // table under a continuing one is not repeated on every page.
  const others = slots
    .filter((slot) => !ran.has(tableIdOfCell(slot.id) ?? ''))
    .map((slot) => (tableIdOfCell(slot.id) !== null && slot.showOn === undefined ? { ...slot, showOn: 'first' as const } : slot))
  const out = spreadSlots(others, plan)
  for (const run of runs) {
    if (!continued.has(run.table.id)) {
      // Kept on its own page with what its first page holds.
      for (const cell of run.pages[0] ?? []) out.push({ ...cell, page: outputPage(plan, run.table.page) })
      continue
    }
    run.pages.forEach((cells, copy) => {
      for (const cell of cells) {
        out.push({ ...cell, id: copyId(cell.id, copy), page: outputPage(plan, run.table.page, copy) })
      }
    })
  }
  return { plan, slots: out }
}
