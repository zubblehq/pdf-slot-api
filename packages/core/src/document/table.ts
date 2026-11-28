import type { RGB, Slot } from './types'
import type { Align, VerticalAlign } from '../layout/wrap'
import type { FontId } from '../fonts/registry'

/**
 * A table row slot: one printed table row, described once and multiplied
 * down the page.
 *
 * A form like a change order log has ten identical rows waiting to be
 * filled. Placing a box in every cell is sixty boxes to draw, name, and
 * keep in line with each other. This records the *pattern* instead -- the
 * columns across, the gap down -- and the cells are worked out from it
 * (`tableCells`), so moving a column edge moves forty boxes at once and
 * "one more row" is a number, not more drawing.
 *
 * Nothing about the export changes: a cell is an ordinary `Slot`, drawn
 * by the same renderer as any other, which is what keeps the preview and
 * the download identical for tables too.
 */
export type TableColumn = {
  /** Stable across every edit, so a cell's id (and the text in it) survives a column being widened or renamed. */
  key: string
  name: string
  /** PDF points. */
  width: number
}

/** The typography every cell in a table shares. */
export type TableStyle = {
  fontId: FontId
  size: number
  color: RGB
  align: Align
  /** Where the text sits in its row; absent = top. */
  verticalAlign?: VerticalAlign
  lineHeight: number
  /** Extra advance after every glyph, PDF points; absent = 0. See `Slot.letterSpacing`. */
  letterSpacing?: number
  /**
   * Space kept clear inside every cell, left and top set apart. Shared,
   * because a table whose columns are padded differently looks like a
   * mistake -- and because setting it once is the only bearable way to
   * pad forty cells.
   */
  paddingLeft?: number
  paddingTop?: number
  /** @deprecated Both at once; kept so tables saved before the two existed still read. */
  padding?: number
}

export type TemplateTable = {
  id: string
  /**
   * What a data file calls this table.
   *
   * A slot's name is how a record says which box a value goes in; a
   * table needs the same, because a record has to be able to say which
   * table its rows are for. Named rather than derived from its position
   * so that moving a table, or adding one before it, does not silently
   * point every data file at a different table.
   */
  name: string
  page: number
  /** Left edge of the first column, PDF points. */
  x: number
  /** Top edge of the first row, PDF points (y grows upward). */
  y: number
  columns: TableColumn[]
  /**
   * Each row's own height, top to bottom. Rows stack directly against
   * one another -- a table has no air between its rows -- so a row's
   * height is also the distance to the row below it, and the number of
   * rows is simply how many heights there are.
   */
  rowHeights: number[]
  style: TableStyle
  /**
   * The cells' backgrounds, as the editor's table look sets them: the
   * header row's (when the first row is a header), every row's, and a
   * stripe on every second body row. Saved with the layout so the slot
   * service paints them; each cell from `tableCells` carries its own.
   */
  look?: TableFillLook
  /**
   * What happens to rows of data the table has no room for: left off
   * (absent or `'cut'`, how every table saved before this behaved), or
   * printed on copies of the table's page (`'continue'`, see
   * `planTablePages`).
   */
  overflow?: TableOverflow
  /**
   * A table that continues fills its page down to here (PDF points, the
   * lowest its rows reach) on its own page, when the user has sized it;
   * absent, down to the foot of the page, clear of any box below it.
   */
  fillBottom?: number
  /**
   * Where the table sits on each page it continues onto, when the user has
   * moved or sized it there: the first continued page's at index 0, the
   * next's at 1, and so on; a page with none sits where the table does on
   * its own page and fills down the page. Its columns, typography and row
   * height are always its own page's.
   */
  continuedBoxes?: (ContinuedBox | null)[]
  /**
   * Where the table sits on a continued page that has no place of its own
   * (`continuedBoxes`): set when the table was moved or sized on its own
   * page, so pages that only exist for longer data stay where the others
   * were rather than following. Absent: where the table is on its own page.
   */
  continuedDefault?: ContinuedBox
}

/**
 * A table's place on one page it continues onto: its left edge, its top,
 * the lowest its rows reach, and its body rows' height there.
 */
export type ContinuedBox = { x?: number; y?: number; bottom?: number; rowHeight?: number }

export const TABLE_OVERFLOWS = ['cut', 'continue'] as const
export type TableOverflow = (typeof TABLE_OVERFLOWS)[number]

/** Whether a table prints the rows it has no room for on extra pages. */
export function tableContinues(table: Pick<TemplateTable, 'overflow'>): boolean {
  return table.overflow === 'continue'
}

/**
 * Everything a table's shared style is, and nothing else.
 *
 * A cell is a slot, so an update meant for a cell carries slot fields --
 * where it is, how wide it is. None of that belongs to the table's
 * typography, and a table that has swallowed an `x` or a `width` lays
 * every one of its cells out on top of the first (see `tableCells`).
 */
export const TABLE_STYLE_KEYS = ['fontId', 'size', 'color', 'align', 'verticalAlign', 'lineHeight', 'letterSpacing', 'paddingLeft', 'paddingTop', 'padding'] as const

/** Just the typography out of whatever was handed over. */
export function tableStyle(patch: Record<string, unknown>): Partial<TableStyle> {
  const style: Record<string, unknown> = {}
  for (const key of TABLE_STYLE_KEYS) if (patch[key] !== undefined) style[key] = patch[key]
  return style as Partial<TableStyle>
}

/** Below this a column is no longer something you can read or click. */
export const MIN_COLUMN_WIDTH = 8

/** Below this a row -- its box or the gap to the next -- is not a row. */
export const MIN_ROW_MEASURE = 4

/**
 * A cell's slot id: derived from the table, the row and the *column key*
 * rather than stored, so the same cell keeps its identity -- and the text
 * typed into it -- across reloads, column resizes and renames.
 */
export function cellId(tableId: string, row: number, columnKey: string): string {
  return `${tableId}#${row}:${columnKey}`
}

/** The table a cell belongs to, or null for an ordinary slot. */
export function tableIdOfCell(slotId: string): string | null {
  const hash = slotId.indexOf('#')
  return hash === -1 ? null : slotId.slice(0, hash)
}

/** What the panel calls a cell: the column, and the row as a person counts them. */
export function cellName(column: TableColumn, row: number): string {
  return `${column.name} ${row + 1}`
}

/** Distance from the table's left edge to the start of column `index`. */
export function columnLeft(table: TemplateTable, index: number): number {
  return table.columns.slice(0, index).reduce((x, column) => x + column.width, table.x)
}

export function tableWidth(table: TemplateTable): number {
  return table.columns.reduce((total, column) => total + column.width, 0)
}

/** How many rows the table has. */
export function rowCount(table: TemplateTable): number {
  return table.rowHeights.length
}

/** Top of the first row to the bottom of the last. */
export function tableHeight(table: TemplateTable): number {
  return table.rowHeights.reduce((total, height) => total + height, 0)
}

/** The top edge of a row, in PDF points: every row above it, stacked. */
export function rowTop(table: TemplateTable, row: number): number {
  return table.y - table.rowHeights.slice(0, row).reduce((total, height) => total + height, 0)
}

/**
 * Every cell of the table, as slots the editor and the renderer can treat
 * like any other -- in reading order (left to right, top to bottom), which
 * is also the order the panel and the Tab key follow.
 */
/** A table's cell backgrounds (`TemplateTable.look`). */
export type TableFillLook = {
  header?: boolean
  headerFill?: RGB
  rowFill?: RGB
  striped?: boolean
  stripeFill?: RGB
}

/** The colour of a stripe when the table names none. */
export const DEFAULT_STRIPE_FILL: RGB = { r: 245 / 255, g: 245 / 255, b: 248 / 255 }

/** The background a cell on `row` takes from its table's look, or none. */
export function tableCellFill(look: TableFillLook | undefined, row: number): RGB | undefined {
  if (!look) return undefined
  if (look.header && row === 0) return look.headerFill
  const body = row - (look.header ? 1 : 0)
  return look.striped && body % 2 === 1 ? (look.stripeFill ?? DEFAULT_STRIPE_FILL) : look.rowFill
}

export function tableCells(table: TemplateTable): Slot[] {
  const cells: Slot[] = []
  const fillOf = (row: number) => tableCellFill(table.look, row)
  table.rowHeights.forEach((height, row) => {
    let x = table.x
    const y = rowTop(table, row)
    for (const column of table.columns) {
      cells.push({
        // The typography first: where a cell is and how big it is comes
        // from the table, and nothing in the style may talk over it.
        ...table.style,
        id: cellId(table.id, row, column.key),
        page: table.page,
        x,
        y,
        width: column.width,
        height,
        text: '',
        ...(fillOf(row) && { fill: fillOf(row) }),
      })
      x += column.width
    }
  })
  return cells
}

/**
 * A data file's rows, turned into the text of this table's cells.
 *
 * A row object is keyed by column *name*, the way a record is keyed by
 * slot name; the cell it fills is found by the column's key, which is
 * what survives a rename. Both lists are allowed to be the wrong length:
 * a column no row mentions prints blank, a key naming no column prints
 * nowhere, and rows past the last one the table has print nowhere either
 * -- there is no ruled line under them to print on. `extraRows` says how
 * many were left over so the caller can say so before generating rather
 * than after.
 */
export function tableCellValues(
  table: TemplateTable,
  rows: readonly Record<string, string>[],
): { values: Record<string, string>; extraRows: number } {
  const values: Record<string, string> = {}
  const fits = Math.min(rows.length, table.rowHeights.length)
  for (let row = 0; row < fits; row++) {
    for (const column of table.columns) {
      const text = rows[row]![column.name]
      if (text !== undefined && text !== '') values[cellId(table.id, row, column.key)] = text
    }
  }
  return { values, extraRows: rows.length - fits }
}

/** The same table with one column a different width; the columns after it shift along. */
export function resizeColumn(table: TemplateTable, key: string, width: number): TemplateTable {
  return {
    ...table,
    columns: table.columns.map((column) =>
      column.key === key ? { ...column, width: Math.max(MIN_COLUMN_WIDTH, width) } : column,
    ),
  }
}

/**
 * A column boundary dragged: the column takes the space it gains from
 * the column on its right, so the table's overall width never moves.
 *
 * This is what lining a table up with a printed one needs. Widening a
 * column by pushing everything after it along drags every boundary you
 * have already placed off its ruled line, so each one has to be set
 * again, in order. Trading with the neighbour leaves every other
 * boundary exactly where it is.
 *
 * The last column has nothing to its right to trade with, so it has no
 * boundary of its own: the table's right edge sizes the whole table
 * instead (see `setTableWidth`).
 */
export function resizeColumnBoundary(table: TemplateTable, key: string, width: number): TemplateTable {
  const index = table.columns.findIndex((column) => column.key === key)
  const column = table.columns[index]
  const neighbour = table.columns[index + 1]
  if (!column || !neighbour) return table

  // The two share a fixed amount of room; neither may vanish out of it.
  const between = column.width + neighbour.width
  const taken = Math.min(Math.max(width, MIN_COLUMN_WIDTH), between - MIN_COLUMN_WIDTH)
  return {
    ...table,
    columns: table.columns.map((candidate, i) =>
      i === index ? { ...candidate, width: taken } : i === index + 1 ? { ...candidate, width: between - taken } : candidate,
    ),
  }
}

/** One more row below the last, the same height as the one above it. */
export function addTableRow(table: TemplateTable): TemplateTable {
  const last = table.rowHeights[table.rowHeights.length - 1] ?? MIN_ROW_MEASURE
  return { ...table, rowHeights: [...table.rowHeights, last] }
}

/**
 * One row made taller or shorter, the rows beneath it moving down to
 * make room -- the way a spreadsheet resizes a row. The table's own
 * height follows; nothing else about it changes.
 */
export function resizeRow(table: TemplateTable, row: number, height: number): TemplateTable {
  if (row < 0 || row >= table.rowHeights.length) return table
  return {
    ...table,
    rowHeights: table.rowHeights.map((current, i) => (i === row ? Math.max(MIN_ROW_MEASURE, height) : current)),
  }
}

/**
 * Drops one row, the way deleting a line from a log does: the table loses
 * a row from the bottom, and everything written below the deleted line
 * moves up one line to close the gap.
 *
 * The printed rows themselves never move -- each one sits on its own ruled
 * line -- so this is expressed as what happens to the *text*: the ids to
 * forget, and the ids whose text shifts into the row above. The caller
 * owns what was typed, so it applies both (see `applyRowRemoval`).
 *
 * Removing the only row is refused -- a table with no rows is not a table.
 */
export function removeTableRow(
  table: TemplateTable,
  row: number,
): { table: TemplateTable; removedIds: string[]; moves: { from: string; to: string }[] } {
  if (table.rowHeights.length <= 1 || row < 0 || row >= table.rowHeights.length) {
    return { table, removedIds: [], moves: [] }
  }
  const removedIds = table.columns.map((column) => cellId(table.id, row, column.key))
  const moves: { from: string; to: string }[] = []
  for (let r = row + 1; r < table.rowHeights.length; r++) {
    for (const column of table.columns) {
      moves.push({ from: cellId(table.id, r, column.key), to: cellId(table.id, r - 1, column.key) })
    }
  }
  const rowHeights = table.rowHeights.filter((_, i) => i !== row)
  return { table: { ...table, rowHeights }, removedIds, moves }
}

/**
 * What was typed, after a row was removed: the deleted row's text is
 * gone and everything below it has moved up one row. Applied in order,
 * so a move overwrites the row it lands on and leaves nothing behind.
 */
export function applyRowRemoval(
  values: Record<string, string>,
  removal: { removedIds: string[]; moves: { from: string; to: string }[] },
): Record<string, string> {
  const next = { ...values }
  for (const id of removal.removedIds) delete next[id]
  for (const { from, to } of removal.moves) {
    const carried = next[from]
    if (carried === undefined) delete next[to]
    else next[to] = carried
    delete next[from]
  }
  return next
}

/**
 * The same table at a new overall width, every column keeping its share.
 *
 * Columns are lined up with something printed on the page, so the whole
 * table is sized as one thing far more often than a single column is:
 * dragging its right edge should take the columns with it rather than
 * stretching the last one.
 */
export function setTableWidth(table: TemplateTable, width: number): TemplateTable {
  const current = tableWidth(table)
  const narrowest = Math.min(...table.columns.map((column) => column.width))
  if (current <= 0 || narrowest <= 0) return table
  // The limit is on the scale, not on each column: clamping columns one
  // by one would keep the wide ones and quietly change every column's
  // share of the table, which is the one thing this must not do.
  const factor = Math.max(MIN_COLUMN_WIDTH / narrowest, width / current)
  return { ...table, columns: table.columns.map((column) => ({ ...column, width: column.width * factor })) }
}

/**
 * The same table at a new overall height, every row keeping its share.
 *
 * What lines a table up with a printed one: drag the corner down to the
 * last ruled line and every row in between lands on its own.
 */
export function setTableHeight(table: TemplateTable, height: number): TemplateTable {
  const current = tableHeight(table)
  const shortest = Math.min(...table.rowHeights)
  if (current <= 0 || shortest <= 0) return table
  // As with the width: the limit is on the scale, so every row keeps the
  // same share of the table it had.
  const factor = Math.max(MIN_ROW_MEASURE / shortest, height / current)
  return { ...table, rowHeights: table.rowHeights.map((row) => row * factor) }
}

/**
 * A table as it was saved before rows had their own heights.
 *
 * Tables used to be described by one row height, a pitch from one row to
 * the next, and a count. Rows now stack directly and carry their own
 * heights, so a saved table is read back with each row taking the old
 * pitch: the rows close up, but every row's top stays where it was and
 * text sits at the top of its box, so nothing printed moves.
 */
/**
 * A table as it may arrive from storage: everything a table is, except
 * that one saved before tables had names has none. Nothing inside the
 * app holds one of these -- a name is put on at the boundary -- but the
 * wire format has to accept them, or every file saved before today
 * stops opening.
 */
export type StoredTable = Omit<TemplateTable, 'name'> & { name?: string }

type LegacyTable = Omit<TemplateTable, 'rowHeights' | 'name'> &
  Partial<Pick<TemplateTable, 'rowHeights' | 'name'>> & {
    rowHeight?: number
    rowPitch?: number
    rowCount?: number
  }

export function tableFromStored(stored: LegacyTable, index = 0): TemplateTable {
  const { rowHeight, rowPitch, rowCount, ...rest } = stored
  // A style that swallowed a slot's geometry is cleaned out here, so a
  // table saved while that was possible lays itself out properly again.
  const table = {
    ...rest,
    // Saved before tables had names. Named by position now so it can be
    // addressed at all; the user renames it to whatever their data calls it.
    name: stored.name && stored.name.trim() !== '' ? stored.name : defaultTableName(index),
    style: { ...tableStyle(stored.style), ...stored.style } as TableStyle,
  }
  table.style = tableStyle(table.style) as TableStyle
  if (stored.rowHeights && stored.rowHeights.length > 0) {
    return { ...table, rowHeights: stored.rowHeights }
  }
  const count = Math.max(1, Math.round(rowCount ?? 1))
  const height = Math.max(MIN_ROW_MEASURE, rowPitch ?? rowHeight ?? MIN_ROW_MEASURE)
  return { ...table, rowHeights: Array.from({ length: count }, () => height) }
}

/** What the nth table on a file is called until someone says otherwise. */
export const defaultTableName = (index: number) => `Table ${index + 1}`

/**
 * A name no other table on the file already has.
 *
 * Two tables of one name cannot both be addressed, and a record naming
 * that name would have to pick one, so a clash is settled when the table
 * is made rather than left for the data file to fall over.
 */
export function uniqueTableName(wanted: string, taken: readonly string[]): string {
  const trimmed = wanted.trim() === '' ? defaultTableName(taken.length) : wanted.trim()
  if (!taken.includes(trimmed)) return trimmed
  for (let n = 2; ; n++) {
    const candidate = `${trimmed} ${n}`
    if (!taken.includes(candidate)) return candidate
  }
}

/**
 * What one row of a table prints on one page: the column names, an item,
 * the running total of the pages before (`carried`), the footer (totals),
 * or nothing.
 */
export type TableRowKind = 'header' | 'item' | 'carried' | 'footer' | 'empty'

/** The rows a table needs besides its items, and where its footer goes. */
export type TablePageLayout = {
  /** How many rows the table has on its own page. */
  rows: number
  /**
   * How many rows it has on the pages after its own: one number for all of
   * them, or the rows on the n-th continued page (1 the first); absent, as
   * many as on its own.
   */
  continuationRows?: number | ((page: number) => number)
  /** The first row of every page prints the column names. */
  header?: boolean
  /** The last page ends with a footer row (totals). */
  footer?: boolean
  /**
   * Every page but the last ends with a row carrying the total so far
   * forward, and every page but the first opens with it, under the header.
   */
  carryForward?: boolean
  /** The footer prints on the table's last row rather than right after the last item. */
  footerAtBottom?: boolean
}

/** One page of a table: the items it prints (`first` up to `first + count`) and what each row is. */
export type TablePage = { first: number; count: number; rows: TableRowKind[] }

/**
 * How a table's items spread over pages when they do not fit on one.
 *
 * Every page prints at least one item, so no page is ever only headings,
 * and the last page prints the footer together with the items left -- at
 * least one -- so a total never stands alone. When the last page would
 * have no room for its footer, the page before gives up rows until it
 * does. The footer is a single row, so it can never be split.
 *
 * A table whose items fit -- or one too small to hold the rows it keeps
 * for itself plus an item -- comes back as a single page, laid out the
 * way a table that does not continue always has been: what does not fit
 * is left off.
 */
export function planTablePages(items: number, layout: TablePageLayout): TablePage[] {
  const header = layout.header ? 1 : 0
  const footer = layout.footer ? 1 : 0
  const carry = layout.carryForward ? 1 : 0
  const rows = Number.isFinite(layout.rows) ? Math.min(MAX_PAGE_ROWS, Math.max(0, Math.floor(layout.rows))) : 0
  // The fewest rows a continued page can work with: its header, its carried
  // rows, its footer and one item -- a page sized smaller still gets those.
  const least = header + 2 * carry + footer + 1
  const asked = (page: number): number => {
    const value = layout.continuationRows
    const asked = value === undefined ? rows : typeof value === 'number' ? value : value(page)
    // Never a row count that is not a number: it would never finish.
    return Number.isFinite(asked) ? Math.min(MAX_PAGE_ROWS, Math.floor(asked)) : rows
  }
  const rowsAt = (page: number): number => (page === 0 ? rows : Math.max(least, asked(page)))

  // Items a page holds: the first page has no carried row at its top, every
  // page but the last keeps one at its foot, and only the last keeps the footer.
  const room = (page: number, last: boolean) =>
    rowsAt(page) - header - (page === 0 ? 0 : carry) - (last ? footer : carry)

  const single = (): TablePage[] => {
    const count = Math.max(0, Math.min(items, rows - header - footer))
    return [{ first: 0, count, rows: pageRows(rows, header, false, count, footer, false, layout.footerAtBottom) }]
  }
  if (items <= room(0, true)) return single()
  // Too small to continue: its own page needs a row for at least one item
  // besides the ones it keeps for itself. A continued page sized smaller
  // than it needs is given the least it needs, so the items still all print.
  // A single item stays with its total on one page, never leaving it alone.
  if (room(0, false) < 1 || items < 2) return single()

  const pages: TablePage[] = []
  let first = 0
  for (let page = 0; ; page++) {
    const left = items - first
    if (page > 0 && left <= room(page, true)) {
      pages.push({ first, count: left, rows: pageRows(rowsAt(page), header, carry > 0, left, footer, false, layout.footerAtBottom) })
      return pages
    }
    // Not the last page: as many as fit, but always leave at least one
    // for the page that carries the footer.
    const count = Math.max(1, Math.min(room(page, false), left - 1))
    pages.push({ first, count, rows: pageRows(rowsAt(page), header, page > 0 && carry > 0, count, 0, carry > 0, false) })
    first += count
  }
}

function pageRows(
  rows: number,
  header: number,
  carriedIn: boolean,
  items: number,
  footer: number,
  carriedOut: boolean,
  footerAtBottom: boolean | undefined,
): TableRowKind[] {
  const kinds: TableRowKind[] = []
  if (header) kinds.push('header')
  if (carriedIn) kinds.push('carried')
  for (let i = 0; i < items; i++) kinds.push('item')
  const tail: TableRowKind[] = []
  if (footer) tail.push('footer')
  if (carriedOut) tail.push('carried')
  // The carried-forward row sits at the foot of the box, like a total
  // line; the footer too when asked, otherwise right after the items.
  const atBottom = carriedOut || footerAtBottom
  if (atBottom) while (kinds.length + tail.length < rows) kinds.push('empty')
  kinds.push(...tail)
  while (kinds.length < rows) kinds.push('empty')
  return kinds.slice(0, rows)
}

/** The item a row prints on a page, or null for a row that prints none. */
export function tablePageItem(page: TablePage, row: number): number | null {
  if (page.rows[row] !== 'item') return null
  let index = 0
  for (let r = 0; r < row; r++) if (page.rows[r] === 'item') index++
  return page.first + index
}

/** Space kept clear at the foot of a page a table continues onto, PDF points. */
export const CONTINUATION_MARGIN = 36

/** The most rows one page of a table is laid out with: past any real page, and a bound on the work. */
export const MAX_PAGE_ROWS = 500

/** Space kept between a table that grows and a box placed below it, PDF points. */
const GROWTH_GAP = 4

/**
 * How far above the foot of the page a table may run: clear of the
 * highest box placed below it (a signature, a total, notes) and of the top
 * of any other table below it, or `CONTINUATION_MARGIN` with none there.
 * Boxes and tables beside it do not count, nor the cells of tables (their
 * table is what counts). `slots` may carry a `showOn`; pass only the boxes
 * that print on the page being laid out.
 */
export function tableFootMargin(
  table: Pick<TemplateTable, 'page' | 'x' | 'y' | 'rowHeights' | 'columns'> & Partial<Pick<TemplateTable, 'id'>>,
  slots: readonly Pick<Slot, 'id' | 'page' | 'x' | 'y' | 'width'>[],
  margin = CONTINUATION_MARGIN,
  tables: readonly Pick<TemplateTable, 'id' | 'page' | 'x' | 'y' | 'columns'>[] = [],
): number {
  const bottom = table.y - table.rowHeights.reduce((total, h) => total + h, 0)
  const left = table.x
  const right = table.x + table.columns.reduce((total, c) => total + c.width, 0)
  const beside = (x: number, width: number) => x >= right || x + width <= left
  let limit = margin
  for (const slot of slots) {
    if (slot.page !== table.page || tableIdOfCell(slot.id) !== null) continue
    if (slot.y > bottom + 0.5 || beside(slot.x, slot.width)) continue
    limit = Math.max(limit, slot.y + GROWTH_GAP)
  }
  for (const other of tables) {
    if (other.id === table.id || other.page !== table.page) continue
    const width = other.columns.reduce((total, c) => total + c.width, 0)
    if (other.y > bottom + 0.5 || beside(other.x, width)) continue
    limit = Math.max(limit, other.y + GROWTH_GAP)
  }
  return limit
}

/** The height of a table's body rows: the row after the header, or its first row with none. */
function bodyRowHeight(rowHeights: readonly number[], header: boolean): number {
  return Math.max(MIN_ROW_MEASURE, rowHeights[header ? 1 : 0] ?? rowHeights[0] ?? MIN_ROW_MEASURE)
}

/**
 * Row heights that fill a box from `top` down to `bottom`: the header row
 * (when there is one) at its own height, then as many body rows as fit,
 * each as tall as the table's body rows. At least the header and one row.
 */
export function fillRowHeights(
  rowHeights: readonly number[],
  top: number,
  bottom: number,
  header = false,
): number[] {
  const headerHeight = header ? (rowHeights[0] ?? 0) : 0
  const body = bodyRowHeight(rowHeights, header)
  const room = (top - bottom - headerHeight + 0.01) / body
  // Bounded both ways: a box set above its own top still gets a row, and
  // one set far past any page does not lay out rows without end.
  const count = Math.min(MAX_PAGE_ROWS, Math.max(1, Number.isFinite(room) ? Math.floor(room) : 1))
  return [...(header ? [headerHeight] : []), ...Array.from({ length: count }, () => body)]
}

/**
 * A table that continues, on its own page: its rows, as tall as its body
 * rows, fill down to where it was sized to (`fillBottom`) or, without that,
 * to `margin` above the foot of the page -- never lower than the margin.
 */
export function filledTable<T extends Pick<TemplateTable, 'y' | 'rowHeights' | 'fillBottom'>>(
  table: T,
  header = false,
  margin = CONTINUATION_MARGIN,
): T {
  const bottom = Math.max(margin, table.fillBottom ?? margin)
  return { ...table, rowHeights: fillRowHeights(table.rowHeights, table.y, bottom, header) }
}

/**
 * The table on its `copy`-th continued page (1 the first): where it was
 * moved or sized there (`continuedBoxes`), else where it sits on its own
 * page, filling down the page. Its columns, typography and row height are
 * its own page's; never lower than `margin` above the foot of the page.
 */
export function continuedTable<
  T extends Pick<TemplateTable, 'x' | 'y' | 'rowHeights' | 'continuedBoxes' | 'continuedDefault'>,
>(table: T, copy: number, header = false, margin = CONTINUATION_MARGIN): T {
  const own = table.continuedBoxes?.[copy - 1] ?? null
  const box = own ?? table.continuedDefault ?? null
  const x = box?.x ?? table.x
  const y = box?.y ?? table.y
  // A bottom set on this page is where it stops; without one it fills down
  // to the margin (clear of boxes below it).
  const bottom = box?.bottom !== undefined ? Math.max(0, box.bottom) : margin
  // Its own row height there, when it was given one.
  const rows = box?.rowHeight
    ? header
      ? [table.rowHeights[0] ?? box.rowHeight, box.rowHeight]
      : [box.rowHeight]
    : table.rowHeights
  return { ...table, x, y, rowHeights: fillRowHeights(rows, y, bottom, header) }
}

/**
 * How far above the foot of the page the table may run on its `copy`-th
 * continued page: clear of the boxes that print there (not those shown on
 * the first page only) and of other tables below where it sits on that page.
 */
export function continuedFootMargin(
  table: Pick<TemplateTable, 'page' | 'x' | 'y' | 'rowHeights' | 'columns' | 'continuedBoxes' | 'continuedDefault'> &
    Partial<Pick<TemplateTable, 'id'>>,
  copy: number,
  slots: readonly (Pick<Slot, 'id' | 'page' | 'x' | 'y' | 'width'> & Partial<Pick<Slot, 'showOn'>>)[],
  tables: readonly Pick<TemplateTable, 'id' | 'page' | 'x' | 'y' | 'columns'>[] = [],
): number {
  const box = table.continuedBoxes?.[copy - 1] ?? table.continuedDefault ?? null
  const placed = { ...table, x: box?.x ?? table.x, y: box?.y ?? table.y }
  return tableFootMargin(placed, slots.filter((slot) => slot.showOn !== 'first'), CONTINUATION_MARGIN, tables)
}
