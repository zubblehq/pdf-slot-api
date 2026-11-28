import { describe, expect, it } from 'vitest'
import {
  addTableRow,
  planTablePages,
  tablePageItem,
  continuedTable,
  fillRowHeights,
  tableFootMargin,
  filledTable,
  type TablePageLayout,
  applyRowRemoval,
  cellId,
  cellName,
  defaultTableName,
  columnLeft,
  removeTableRow,
  tableCellValues,
  uniqueTableName,
  resizeColumn,
  tableCells,
  tableHeight,
  tableWidth,
  tableStyle,
  resizeColumnBoundary,
  resizeRow,
  rowCount,
  tableFromStored,
  setTableWidth,
  setTableHeight,
  MIN_COLUMN_WIDTH,
  MIN_ROW_MEASURE,
  type TemplateTable,
} from '../src/document/table.js'

/** n rows, all the height of a printed line. */
const rows = (n: number, height = 22) => Array.from({ length: n }, () => height)

/** A change-order log: four columns, ten rows stacked 22pt each. */
function makeTable(overrides: Partial<TemplateTable> = {}): TemplateTable {
  return {
    id: 't1',
    name: 'Change orders',
    page: 0,
    x: 40,
    y: 500,
    columns: [
      { key: 'c1', name: 'No.', width: 30 },
      { key: 'c2', name: 'Date', width: 60 },
      { key: 'c3', name: 'Description', width: 260 },
      { key: 'c4', name: 'Amount', width: 80 },
    ],
    rowHeights: rows(10),
    style: { fontId: 'sans', size: 10, color: { r: 0, g: 0, b: 0 }, align: 'left', lineHeight: 1.2 },
    ...overrides,
  }
}

describe('a table is a row multiplied downward', () => {
  it('lays every cell out from the columns and the row heights -- nothing is stored per cell', () => {
    const cells = tableCells(makeTable())
    expect(cells).toHaveLength(40)

    // Row 0 runs along the top edge; each column starts where the last ended.
    const [no, date, description, amount] = cells
    expect([no!.x, date!.x, description!.x, amount!.x]).toEqual([40, 70, 130, 390])
    expect([no!.width, date!.width, description!.width, amount!.width]).toEqual([30, 60, 260, 80])
    expect(cells.slice(0, 4).every((c) => c.y === 500)).toBe(true)

    // Each row sits directly under the one above (PDF y grows upward).
    expect(cells[4]!.y).toBe(478)
    expect(cells[8]!.y).toBe(456)
    expect(cells.at(-1)!.y).toBe(500 - 9 * 22)
  })

  it('gives every cell the table\'s typography and its own height', () => {
    const cells = tableCells(makeTable())
    expect(cells[0]).toMatchObject({ page: 0, fontId: 'sans', size: 10, align: 'left', lineHeight: 1.2, height: 22, text: '' })
  })

  it('names cells by column and row number, for the panel and the form', () => {
    expect(cellName(makeTable().columns[2]!, 0)).toBe('Description 1')
    expect(cellName(makeTable().columns[2]!, 9)).toBe('Description 10')
  })

  it('ids are derived, so what was typed survives a reload and a re-layout', () => {
    const table = makeTable()
    const before = tableCells(table)
    // Widen a column: same cells, same ids, new geometry.
    const after = tableCells(resizeColumn(table, 'c2', 90))
    expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id))
    expect(cellId(table.id, 3, 'c2')).toBe('t1#3:c2')
    expect(after[1]!.width).toBe(90)
    // Everything to the right of it shifts by the difference.
    expect(after[2]!.x).toBe(before[2]!.x + 30)
  })

  it('a column never collapses past a usable width', () => {
    const narrowed = resizeColumn(makeTable(), 'c1', 2)
    expect(narrowed.columns[0]!.width).toBeGreaterThanOrEqual(8)
  })

  it('adding a row puts it directly below the last, the same height as it', () => {
    const grown = addTableRow(makeTable({ rowHeights: rows(2) }))
    expect(rowCount(grown)).toBe(3)
    expect(grown.rowHeights).toEqual([22, 22, 22])
    const cells = tableCells(grown)
    expect(cells).toHaveLength(12)
    expect(cells.at(-1)!.y).toBe(500 - 2 * 22)
  })

  it('removing a row drops a line: the table loses a row and what was below moves up', () => {
    const table = makeTable({ rowHeights: rows(3) })
    const removal = removeTableRow(table, 1)
    expect(rowCount(removal.table)).toBe(2)
    expect(removal.removedIds).toEqual(['t1#1:c1', 't1#1:c2', 't1#1:c3', 't1#1:c4'])

    // The printed rows stay on their ruled lines; there is one fewer.
    const cells = tableCells(removal.table)
    expect(cells).toHaveLength(8)
    expect(cells.map((c) => c.y)).toEqual([500, 500, 500, 500, 478, 478, 478, 478])

    // Row 3's text is now row 2's, and nothing is left behind on row 3.
    const after = applyRowRemoval(
      { 't1#0:c1': 'one', 't1#1:c1': 'two', 't1#2:c1': 'three' },
      removal,
    )
    expect(after).toEqual({ 't1#0:c1': 'one', 't1#1:c1': 'three' })
  })

  it('a row removed from the middle leaves no text stranded on a row that no longer exists', () => {
    const removal = removeTableRow(makeTable({ rowHeights: rows(3) }), 0)
    const after = applyRowRemoval({ 't1#0:c2': 'a', 't1#2:c2': 'c' }, removal)
    // 'a' is gone with row 1; row 2 was empty, so row 1 ends up empty too.
    expect(after).toEqual({ 't1#1:c2': 'c' })
  })

  it('the last row cannot be removed away: a table always has one', () => {
    const { table, removedIds, moves } = removeTableRow(makeTable({ rowHeights: rows(1) }), 0)
    expect(rowCount(table)).toBe(1)
    expect(removedIds).toEqual([])
    expect(moves).toEqual([])
  })

  it('measures itself, for the outline the editor draws around it', () => {
    const table = makeTable({ rowHeights: rows(3) })
    expect(tableWidth(table)).toBe(430)
    // Rows stack, so the table is simply its rows added up.
    expect(tableHeight(table)).toBe(3 * 22)
    expect(tableHeight(makeTable({ rowHeights: [30, 20, 10] }))).toBe(60)
    expect(columnLeft(table, 2)).toBe(130)
  })
})

describe('sizing a whole table', () => {
  // makeTable: 30 + 60 + 260 + 80 = 430pt across, 10 rows 22pt apart.
  it('a new width is shared out, so columns lined up with a form stay in proportion', () => {
    const wider = setTableWidth(makeTable(), 860)
    expect(tableWidth(wider)).toBeCloseTo(860)
    expect(wider.columns.map((column) => column.width)).toEqual([60, 120, 520, 160])
  })

  it('every column keeps the same share of the table it had', () => {
    const before = makeTable()
    const after = setTableWidth(before, 215)
    before.columns.forEach((column, i) => {
      expect(after.columns[i]!.width / tableWidth(after)).toBeCloseTo(column.width / tableWidth(before))
    })
  })

  it('a table squeezed too far stops at its narrowest column, still in proportion', () => {
    const before = makeTable()
    const tiny = setTableWidth(before, 1)
    expect(Math.min(...tiny.columns.map((column) => column.width))).toBeCloseTo(MIN_COLUMN_WIDTH)
    before.columns.forEach((column, i) => {
      expect(tiny.columns[i]!.width / tableWidth(tiny)).toBeCloseTo(column.width / tableWidth(before))
    })
  })

  it('a new height is shared out, every row keeping its proportion', () => {
    const taller = setTableHeight(makeTable(), 440) // twice 220
    expect(tableHeight(taller)).toBeCloseTo(440)
    expect(taller.rowHeights).toEqual(rows(10, 44))
  })

  it('rows of different heights stay in proportion to one another', () => {
    const uneven = makeTable({ rowHeights: [40, 20, 20] })
    const shorter = setTableHeight(uneven, 40)
    expect(tableHeight(shorter)).toBeCloseTo(40)
    expect(shorter.rowHeights).toEqual([20, 10, 10])
  })

  it('rows never close up to nothing', () => {
    const squeezed = setTableHeight(makeTable({ rowHeights: [40, 20] }), 1)
    expect(Math.min(...squeezed.rowHeights)).toBeCloseTo(MIN_ROW_MEASURE)
    expect(squeezed.rowHeights[0]! / squeezed.rowHeights[1]!).toBeCloseTo(2)
  })

  it('one row resized pushes the rows below it down, as a spreadsheet does', () => {
    const table = resizeRow(makeTable({ rowHeights: rows(3) }), 0, 40)
    expect(table.rowHeights).toEqual([40, 22, 22])
    // The first row's top has not moved; the ones below start lower.
    const cells = tableCells(table)
    expect(cells[0]!.y).toBe(500)
    expect(cells[4]!.y).toBe(460)
    expect(cells[8]!.y).toBe(438)
    expect(tableHeight(table)).toBe(84)
  })

  it('a resized row still cannot vanish, and an unknown row changes nothing', () => {
    expect(resizeRow(makeTable({ rowHeights: rows(2) }), 1, -10).rowHeights).toEqual([22, MIN_ROW_MEASURE])
    const before = makeTable({ rowHeights: rows(2) })
    expect(resizeRow(before, 5, 30)).toEqual(before)
  })

  it('a table saved before rows had their own heights reads back with them', () => {
    // The old shape: one height, a pitch to the next row, and a count.
    const stored = { ...makeTable(), rowHeights: undefined, rowHeight: 16, rowPitch: 22, rowCount: 4 }
    const table = tableFromStored(stored as never)
    expect(table.rowHeights).toEqual(rows(4))
    expect('rowPitch' in table).toBe(false)
    expect('rowCount' in table).toBe(false)
    // Every row's top is where the old pitch put it, so nothing printed moves.
    expect(tableCells(table).filter((_, i) => i % 4 === 0).map((c) => c.y)).toEqual([500, 478, 456, 434])
  })

  it('a table already in the new shape is left as it is', () => {
    const table = makeTable({ rowHeights: [30, 20] })
    expect(tableFromStored(table).rowHeights).toEqual([30, 20])
  })
})

describe('dragging a column boundary', () => {
  // makeTable: No. 30 | Date 60 | Description 260 | Amount 80 -- 430 across.
  it('takes the space from the column on the right, so the table never changes width', () => {
    const before = makeTable()
    const after = resizeColumnBoundary(before, 'c2', 100) // Date 60 -> 100
    expect(after.columns.map((column) => column.width)).toEqual([30, 100, 220, 80])
    expect(tableWidth(after)).toBe(tableWidth(before))
  })

  it('leaves every other boundary exactly where it was', () => {
    // The point of the whole thing: a boundary already lined up with a
    // printed rule must not move because an earlier one was set.
    const table = resizeColumnBoundary(makeTable(), 'c1', 50) // No. 30 -> 50
    // Boundaries are cumulative left edges: 40 | 90 | 130 | 390 | 470.
    const edges = table.columns.map((_, i) => columnLeft(table, i))
    expect(edges).toEqual([40, 90, 130, 390])
    // Only the first boundary moved; Description and Amount start where they did.
    expect(columnLeft(makeTable(), 2)).toBe(130)
    expect(columnLeft(makeTable(), 3)).toBe(390)
  })

  it('stops when the neighbour has no more to give', () => {
    const table = resizeColumnBoundary(makeTable(), 'c2', 1000)
    // Date and Description share 320pt; Description keeps the minimum.
    expect(table.columns[1]!.width).toBe(320 - MIN_COLUMN_WIDTH)
    expect(table.columns[2]!.width).toBe(MIN_COLUMN_WIDTH)
    expect(tableWidth(table)).toBe(430)
  })

  it('will not let the dragged column vanish either', () => {
    const table = resizeColumnBoundary(makeTable(), 'c2', -50)
    expect(table.columns[1]!.width).toBe(MIN_COLUMN_WIDTH)
    expect(table.columns[2]!.width).toBe(320 - MIN_COLUMN_WIDTH)
  })

  it('the last column has no boundary of its own -- the right edge sizes the table', () => {
    const before = makeTable()
    expect(resizeColumnBoundary(before, 'c4', 200)).toEqual(before)
  })

  it('an unknown column changes nothing', () => {
    const before = makeTable()
    expect(resizeColumnBoundary(before, 'nope', 100)).toEqual(before)
  })
})

describe('a table\'s style is typography and nothing else', () => {
  it('keeps only the typography out of whatever it is handed', () => {
    expect(tableStyle({ size: 12, align: 'right', x: 40, width: 200, text: 'no', id: 'no' }))
      .toEqual({ size: 12, align: 'right' })
  })

  it('letter spacing is typography: kept in the style, and every cell carries it', () => {
    expect(tableStyle({ letterSpacing: -0.5, x: 3 })).toEqual({ letterSpacing: -0.5 })
    const table = makeTable({ style: { ...makeTable().style, letterSpacing: 1.5 } })
    expect(tableCells(table).every((cell) => cell.letterSpacing === 1.5)).toBe(true)
    expect(tableFromStored(table).style.letterSpacing).toBe(1.5)
  })

  it('a cell\'s place and size come from the table, whatever the style says', () => {
    // A cell is a slot, so an update meant for one carries slot fields.
    // If those reach the style, every cell lands on top of the first.
    const poisoned = makeTable()
    ;(poisoned.style as Record<string, unknown>).x = 49
    ;(poisoned.style as Record<string, unknown>).width = 50

    const cells = tableCells(poisoned)
    const row0 = cells.slice(0, 4)
    expect(row0.map((c) => c.x)).toEqual([40, 70, 130, 390])
    expect(row0.map((c) => c.width)).toEqual([30, 60, 260, 80])
  })

  it('a table saved with geometry in its style is cleaned when it is opened', () => {
    const poisoned = makeTable()
    ;(poisoned.style as Record<string, unknown>).x = 49
    ;(poisoned.style as Record<string, unknown>).width = 50

    const table = tableFromStored(poisoned)
    expect(Object.keys(table.style).sort()).toEqual(['align', 'color', 'fontId', 'lineHeight', 'size'])
    expect(tableCells(table).slice(0, 4).map((c) => c.width)).toEqual([30, 60, 260, 80])
  })
})

describe('a table is filled from a data file by name', () => {
  const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => ({
    'No.': String(i + 1), Date: `03/1${i}`, Description: `Item ${i + 1}`, Amount: `${i + 1}00.00`,
  }))

  it('puts each row of the data down the table, keyed by column name', () => {
    const table = makeTable()
    const { values, extraRows } = tableCellValues(table, rowsOf(2))

    expect(extraRows).toBe(0)
    expect(values[cellId('t1', 0, 'c1')]).toBe('1')
    expect(values[cellId('t1', 0, 'c3')]).toBe('Item 1')
    expect(values[cellId('t1', 1, 'c4')]).toBe('200.00')
    // Row three of the table was not in the data, so it stays as it is.
    expect(values[cellId('t1', 2, 'c1')]).toBeUndefined()
  })

  it('leaves a column no row mentions blank and ignores a key naming no column', () => {
    const table = makeTable()
    const { values } = tableCellValues(table, [{ 'No.': '1', Nonsense: 'ignored' }])

    expect(values[cellId('t1', 0, 'c1')]).toBe('1')
    expect(Object.values(values)).not.toContain('ignored')
    expect(values[cellId('t1', 0, 'c2')]).toBeUndefined()
  })

  it('counts the rows that do not fit rather than printing where there is no line', () => {
    // makeTable is ten rows; twelve rows of data is two too many.
    const { values, extraRows } = tableCellValues(makeTable(), rowsOf(12))

    expect(extraRows).toBe(2)
    expect(values[cellId('t1', 9, 'c1')]).toBe('10')
    expect(values[cellId('t1', 10, 'c1')]).toBeUndefined()
  })
})

describe('table names', () => {
  it('numbers a table by its position until it is renamed', () => {
    expect(defaultTableName(0)).toBe('Table 1')
    expect(defaultTableName(2)).toBe('Table 3')
  })

  it('will not hand out a name another table already has', () => {
    expect(uniqueTableName('Change orders', [])).toBe('Change orders')
    expect(uniqueTableName('Change orders', ['Change orders'])).toBe('Change orders 2')
    expect(uniqueTableName('Change orders', ['Change orders', 'Change orders 2'])).toBe('Change orders 3')
    // A name that is only spaces is no name at all.
    expect(uniqueTableName('   ', ['Table 1'])).toBe('Table 2')
  })

  it('names a table that was saved before tables had names', () => {
    const stored = { ...makeTable(), name: undefined }
    expect(tableFromStored(stored, 1).name).toBe('Table 2')
    // And leaves a name that is already there alone.
    expect(tableFromStored(makeTable(), 1).name).toBe('Change orders')
  })
})

describe('planTablePages', () => {
  // A 22-row table: header + 20 items + footer on its last page, 21 items on any other.
  const g703 = { rows: 22, header: true, footer: true }
  const counts = (items: number, layout: TablePageLayout = g703) => planTablePages(items, layout).map((p) => p.count)

  it('keeps a table that fits on one page, laid out as before', () => {
    const [page] = planTablePages(20, g703)
    expect(planTablePages(20, g703)).toHaveLength(1)
    expect(page!.rows[0]).toBe('header')
    expect(page!.rows[20]).toBe('item')
    expect(page!.rows[21]).toBe('footer')
  })

  it('puts the footer right after the items on one page', () => {
    const [page] = planTablePages(5, g703)
    expect(page!.rows.slice(0, 7)).toEqual(['header', 'item', 'item', 'item', 'item', 'item', 'footer'])
  })

  it('never leaves the total alone: one more item than fits moves a row down with it', () => {
    const pages = planTablePages(21, g703)
    expect(pages.map((p) => p.count)).toEqual([20, 1])
    expect(pages[1]!.rows.slice(0, 3)).toEqual(['header', 'item', 'footer'])
  })

  it('never prints a page without items, and prints every item once', () => {
    for (let items = 0; items <= 200; items++) {
      const pages = planTablePages(items, g703)
      const total = pages.reduce((n, p) => n + p.count, 0)
      if (pages.length > 1) {
        expect(total).toBe(items)
        expect(pages.every((p) => p.count >= 1)).toBe(true)
        expect(pages.slice(0, -1).every((p) => !p.rows.includes('footer'))).toBe(true)
        expect(pages.at(-1)!.rows.filter((r) => r === 'footer')).toHaveLength(1)
        pages.forEach((p, i) => i > 0 && expect(p.first).toBe(pages[i - 1]!.first + pages[i - 1]!.count))
      }
      pages.forEach((p) => expect(p.rows).toHaveLength(22))
    }
  })

  it('spreads 50 items as 21, 21, 8 + total', () => {
    expect(counts(50)).toEqual([21, 21, 8])
    expect(counts(42)).toEqual([21, 20, 1])
  })

  it('carries the running total forward at the foot of each page and opens the next with it', () => {
    const pages = planTablePages(45, { ...g703, carryForward: true })
    expect(pages.map((p) => p.count)).toEqual([20, 19, 6])
    expect(pages[0]!.rows.at(-1)).toBe('carried')
    expect(pages[1]!.rows.slice(0, 2)).toEqual(['header', 'carried'])
    expect(pages[1]!.rows.at(-1)).toBe('carried')
    expect(pages[2]!.rows.slice(0, 2)).toEqual(['header', 'carried'])
    expect(pages[2]!.rows).toContain('footer')
  })

  it('puts the footer on the last row when asked', () => {
    const pages = planTablePages(30, { ...g703, footerAtBottom: true })
    expect(pages.at(-1)!.rows.at(-1)).toBe('footer')
  })

  it('a data-file table with no header or footer just splits into pages of rows', () => {
    expect(counts(25, { rows: 10 })).toEqual([10, 10, 5])
  })

  it('gives up only on a table whose own page cannot hold an item', () => {
    expect(planTablePages(10, { rows: 1, header: true, footer: true })).toHaveLength(1)
  })

  it('never drops items because a continued page was sized too small', () => {
    // Header + footer + carry rows on each page, and copies sized to 2 rows.
    const pages = planTablePages(10, { rows: 7, header: true, footer: true, carryForward: true, continuationRows: 2 })
    expect(pages.reduce((n, p) => n + p.count, 0)).toBe(10)
    expect(pages.length).toBeGreaterThan(1)
  })

  it('tells which item a row prints', () => {
    const [, second] = planTablePages(25, g703)
    expect(tablePageItem(second!, 0)).toBeNull()
    // 21 items on the first page, so the second opens with item 21.
    expect(tablePageItem(second!, 1)).toBe(21)
    expect(tablePageItem(second!, 4)).toBe(24)
    expect(tablePageItem(second!, 5)).toBeNull()
  })
})

describe('filling pages', () => {
  const table = { x: 40, y: 500, rowHeights: [20, 20, 20] }
  it('fills its own page down to the foot, rows as tall as its body rows', () => {
    expect(filledTable(table).rowHeights).toHaveLength(23) // (500 - 36) / 20
  })
  it('fills only down to where it was sized on its own page', () => {
    expect(filledTable({ ...table, fillBottom: 400 }).rowHeights).toHaveLength(5)
  })
  it('keeps the header row its own height', () => {
    const heights = fillRowHeights([30, 20, 20], 500, 36, true)
    expect(heights[0]).toBe(30)
    expect(heights).toHaveLength(1 + Math.floor((500 - 36 - 30) / 20))
  })
  it('fills each continued page down the page, from where it sits on its own page', () => {
    const copy = continuedTable(table, 1)
    expect(copy.y).toBe(500)
    expect(copy.rowHeights).toHaveLength(23)
  })
  it('places and sizes each continued page on its own', () => {
    const moved = { ...table, continuedBoxes: [null, { x: 60, y: 700, bottom: 300 }] }
    expect(continuedTable(moved, 1).y).toBe(500)
    const second = continuedTable(moved, 2)
    expect([second.x, second.y]).toEqual([60, 700])
    expect(second.rowHeights).toHaveLength(20) // (700 - 300) / 20
  })
  it('gives a continued page its own row height', () => {
    const own = continuedTable({ ...table, continuedBoxes: [{ rowHeight: 40 }] }, 1)
    expect(own.rowHeights.every((h) => h === 40)).toBe(true)
    expect(own.rowHeights).toHaveLength(11) // (500 - 36) / 40
  })
  it('plans a different number of rows on each continued page', () => {
    // 3 on its own page, then 5, then 10 on every page after.
    const pages = planTablePages(30, { rows: 3, continuationRows: (page) => (page === 1 ? 5 : 10) })
    expect(pages.map((p) => p.count)).toEqual([3, 5, 10, 10, 2])
  })
})

describe('audit fixes', () => {
  it('a row count that is not a number never hangs the planner', () => {
    const pages = planTablePages(30, { rows: 5, continuationRows: () => Number.NaN })
    expect(pages.reduce((n, p) => n + p.count, 0)).toBe(30)
  })
  it('one item stays on one page with its total', () => {
    expect(planTablePages(1, { rows: 2, header: true, footer: true })).toHaveLength(1)
  })
  it('a bottom set on a continued page wins over the margin', () => {
    const t = { x: 40, y: 500, rowHeights: [20], continuedBoxes: [{ bottom: 100 }] }
    expect(continuedTable(t, 1, false, 300).rowHeights).toHaveLength(20)
  })
  it('pages that only exist for longer data sit where the default says', () => {
    const t = { x: 40, y: 500, rowHeights: [20], continuedDefault: { x: 60, y: 600 } }
    expect([continuedTable(t, 3).x, continuedTable(t, 3).y]).toEqual([60, 600])
  })
  it('a box set far off the page lays out a bounded number of rows', () => {
    const t = { x: 40, y: 500, rowHeights: [20], continuedBoxes: [{ y: 2e6 }] }
    expect(continuedTable(t, 1).rowHeights.length).toBeLessThanOrEqual(500)
  })
  it('stops above another table below it', () => {
    const items = { id: 'a', page: 0, x: 40, y: 500, rowHeights: [20], columns: [{ key: 'k', name: 'K', width: 100 }] }
    const totals = { id: 'b', page: 0, x: 40, y: 300, columns: [{ key: 'k', name: 'K', width: 100 }] }
    expect(tableFootMargin(items, [], undefined, [totals])).toBe(304)
  })
})
