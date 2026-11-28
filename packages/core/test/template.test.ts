import { expect, test } from 'vitest'
import { continueTables, outputPage, planPages, spreadSlots, toLayout, toSlots, toValues, type TemplateLayout } from '../src/document/template.js'
import { recordPages, recordToValues } from '../src/document/records.js'
import type { Slot } from '../src/document/types.js'
import type { TemplateTable } from '../src/document/table.js'

const slot = (over: Partial<Slot>): Slot => ({
  id: 'a', page: 0, x: 10, y: 700, width: 200, text: '', fontId: 'sans', size: 14,
  color: { r: 0, g: 0, b: 0 }, align: 'left', lineHeight: 1.2, ...over,
})

test('toSlots orders by `order`, fills text from values, and leaves text empty when there is no value', () => {
  const layout: TemplateLayout = {
    fileId: 'f', updatedAt: 't',
    slots: [
      { ...slot({ id: 'b' }), text: undefined as never, name: 'Date', order: 1 },
      { ...slot({ id: 'a' }), text: undefined as never, name: 'CO#', order: 0 },
    ].map(({ text: _t, ...rest }) => rest),
  }
  const slots = toSlots(layout, { fileId: 'f', updatedAt: 't', values: { a: '001' } })
  expect(slots.map((s) => s.id)).toEqual(['a', 'b'])
  expect(slots[0]!.text).toBe('001')
  expect(slots[1]!.text).toBe('')
  expect('name' in slots[0]!).toBe(false)
})

test('toLayout assigns order from array position and drops text', () => {
  const layout = toLayout('f', [slot({ id: 'x', text: 'sample' }), slot({ id: 'y' })], { x: 'Name', y: 'Other' }, 't')
  expect(layout.slots.map((s) => [s.id, s.name, s.order])).toEqual([['x', 'Name', 0], ['y', 'Other', 1]])
  expect('text' in layout.slots[0]!).toBe(false)
  expect(layout.fileId).toBe('f')
})

test('toLayout falls back to "Slot N" for a slot with no name', () => {
  const layout = toLayout('f', [slot({ id: 'x' })], {}, 't')
  expect(layout.slots[0]!.name).toBe('Slot 1')
})

test('toValues keeps only non-empty text, keyed by slot id', () => {
  const values = toValues('f', [slot({ id: 'x', text: 'hi' }), slot({ id: 'y', text: '' })], 't')
  expect(values.values).toEqual({ x: 'hi' })
})

test('layout -> slots -> layout round-trips', () => {
  const original = toLayout('f', [slot({ id: 'x', x: 1, y: 2 }), slot({ id: 'y', size: 20 })], { x: 'A', y: 'B' }, 't')
  const again = toLayout('f', toSlots(original), { x: 'A', y: 'B' }, 't')
  expect(again).toEqual(original)
})

const table: TemplateTable = {
  id: 't1', name: 'Change orders', page: 0, x: 40, y: 500,
  columns: [{ key: 'c1', name: 'No.', width: 30 }, { key: 'c2', name: 'Date', width: 60 }],
  rowHeights: [20, 20],
  style: { fontId: 'sans', size: 10, color: { r: 0, g: 0, b: 0 }, align: 'left', lineHeight: 1.2 },
}

test('a table\'s cells come back as ordinary slots, carrying what was typed into them', () => {
  const layout = { fileId: 'f', slots: [], tables: [table], updatedAt: 't' }
  const slots = toSlots(layout, { fileId: 'f', values: { 't1#1:c2': '04/11' }, updatedAt: 't' })
  expect(slots).toHaveLength(4)
  expect(slots.map((s) => s.id)).toEqual(['t1#0:c1', 't1#0:c2', 't1#1:c1', 't1#1:c2'])
  expect(slots[3]!.text).toBe('04/11')
  expect(slots[3]).toMatchObject({ x: 70, y: 480, width: 60 })
})

test('toLayout keeps the table but never writes its cells down as slots', () => {
  const slots = toSlots({ fileId: 'f', slots: [], tables: [table], updatedAt: 't' })
  const layout = toLayout('f', [...slots, slot({ id: 'free' })], { free: 'Signature' }, 't', [table])
  expect(layout.slots.map((s) => s.id)).toEqual(['free'])
  expect(layout.tables).toEqual([table])
})

test('layout -> slots -> layout round-trips with a table in it', () => {
  const original = toLayout('f', toSlots({ fileId: 'f', slots: [], tables: [table], updatedAt: 't' }), {}, 't', [table])
  const again = toLayout('f', toSlots(original), {}, 't', original.tables)
  expect(again).toEqual(original)
})

test('a layout saved before tables existed still opens', () => {
  const slots = toSlots({ fileId: 'f', slots: [{ ...slot({ id: 'x' }), name: 'A', order: 0, text: undefined as never }], updatedAt: 't' } as never)
  expect(slots).toHaveLength(1)
})

test('a page plan copies a page and moves the pages after it down', () => {
  const plan = planPages(3, { 1: 3 })
  expect(plan.pageOrder).toEqual([0, 1, 1, 1, 2])
  expect(outputPage(plan, 2)).toBe(4)
  expect(outputPage(plan, 1, 2)).toBe(3)
})

test('boxes follow their showOn onto the copies', () => {
  const base = { x: 0, y: 0, width: 10, text: 'x', fontId: 'sans', size: 10, color: { r: 0, g: 0, b: 0 }, align: 'left', lineHeight: 1.2 } as const
  const slots: Slot[] = [
    { ...base, id: 'every', page: 0 },
    { ...base, id: 'first', page: 0, showOn: 'first' },
    { ...base, id: 'last', page: 0, showOn: 'last' },
    { ...base, id: 'after', page: 1 },
  ]
  const out = spreadSlots(slots, planPages(2, { 0: 3 }))
  const where = (id: string) => out.filter((s) => s.id.split('@')[0] === id).map((s) => s.page)
  expect(where('every')).toEqual([0, 1, 2])
  expect(where('first')).toEqual([0])
  expect(where('last')).toEqual([2])
  expect(where('after')).toEqual([3])
  expect(new Set(out.map((s) => s.id)).size).toBe(out.length)
})

test('a continuing table swaps its cells for each page, and only one per page continues', () => {
  const layout = { fileId: 'f', slots: [], tables: [table], updatedAt: 't' }
  const cells = toSlots(layout)
  const page = (text: string) => cells.map((c) => ({ ...c, text }))
  const { plan, slots } = continueTables(cells, 1, [{ table, pages: [page('a'), page('b')] }])
  expect(plan.pageOrder).toEqual([0, 0])
  expect(slots.filter((s) => s.page === 1).every((s) => s.text === 'b')).toBe(true)
  expect(slots).toHaveLength(cells.length * 2)
  // A second table on the same page does not fail the document: it keeps its first page only.
  const other = { ...table, id: 'other' }
  const otherCells = page('x').map((c) => ({ ...c, id: c.id.replace('t1#', 'other#') }))
  const two = continueTables([...cells, ...otherCells], 1, [
    { table, pages: [page('a'), page('b')] },
    { table: other, pages: [otherCells, otherCells] },
  ])
  expect(two.plan.pageOrder).toEqual([0, 0])
  expect(two.slots.filter((s) => s.id.startsWith('other#')).map((s) => s.page)).toEqual(otherCells.map(() => 0))
})

test('a record with more rows than a continuing table has prints them on copies of its page', () => {
  const continuing = { ...table, overflow: 'continue' as const }
  const layout: TemplateLayout = { fileId: 'f', slots: [], tables: [continuing], updatedAt: 't' }
  const rows = continuing.rowHeights.length
  const record = { [continuing.name]: Array.from({ length: rows * 2 + 1 }, (_, i) => ({ [continuing.columns[0]!.name]: `item ${i}` })) }
  const filled = toSlots(layout, { fileId: 'f', updatedAt: 't', values: recordToValues(layout, record) })
  const { plan, slots } = recordPages(layout, record, filled, 1)
  // It fills its own page down to the foot: all five fit there.
  expect(plan.pageOrder).toEqual([0])
  const printed = slots.filter((s) => s.text.startsWith('item')).map((s) => s.text)
  expect(printed).toHaveLength(rows * 2 + 1)
  expect(printed.at(-1)).toBe(`item ${rows * 2}`)
  // Not continuing: nothing changes.
  const cut: TemplateLayout = { ...layout, tables: [table] }
  expect(recordPages(cut, record, filled, 1).plan.pageOrder).toEqual([0])
})

test('every page fills down to just above a box below the table', () => {
  const continuing = { ...table, overflow: 'continue' as const }
  const below = { id: 'sig', name: 'Signature', order: 0, page: 0, x: 40, y: 400, width: 100, fontId: 'sans' as const, size: 10, color: { r: 0, g: 0, b: 0 }, align: 'left' as const, lineHeight: 1.2 }
  const layout: TemplateLayout = { fileId: 'f', slots: [below], tables: [continuing], updatedAt: 't' }
  const record = { [continuing.name]: Array.from({ length: 10 }, (_, i) => ({ 'No.': `item ${i}` })) }
  const filled = toSlots(layout, { fileId: 'f', updatedAt: 't', values: recordToValues(layout, record) })
  const { plan, slots } = recordPages(layout, record, filled, 1)
  // Top at 500, 20pt rows, the box's top at 400: (500 - 404) / 20 = 4 rows a page. 4 + 4 + 2.
  expect(plan.pageOrder).toEqual([0, 0, 0])
  const cells = slots.filter((s) => s.text.startsWith('item'))
  expect(cells).toHaveLength(10)
  expect(cells.every((c) => c.y - (c.height ?? 0) >= 404 - 0.01)).toBe(true)
  expect(slots.filter((s) => s.id.startsWith('sig')).map((s) => s.page)).toEqual([0, 1, 2])
})

test('a table under a continuing one stops it, and prints only on its own page', () => {
  const items = { ...table, id: 'items', name: 'Items', overflow: 'continue' as const }
  const totals = { ...table, id: 'totals', name: 'Totals', y: 300 }
  const layout: TemplateLayout = { fileId: 'f', slots: [], tables: [items, totals], updatedAt: 't' }
  const record = { Items: Array.from({ length: 30 }, (_, i) => ({ 'No.': `item ${i}` })) }
  const filled = toSlots(layout, { fileId: 'f', updatedAt: 't', values: recordToValues(layout, record) })
  const { plan, slots } = recordPages(layout, record, filled, 1)
  expect(plan.pageOrder.length).toBeGreaterThan(1)
  const itemCells = slots.filter((s) => s.id.startsWith('items#') && s.page === 0)
  expect(itemCells.every((c) => c.y - (c.height ?? 0) >= 304 - 0.01)).toBe(true)
  expect(new Set(slots.filter((s) => s.id.startsWith('totals#')).map((s) => s.page))).toEqual(new Set([0]))
})

// --- Fields: boxes that are not plain text (document/fields.ts) ---

import { fieldText, formatDatePart, isTicked, pageNumberText, readDay, resolveFields } from '../src/document/fields.js'

const box = (over: Partial<Slot>): Slot => ({
  id: 'b', page: 0, x: 0, y: 700, width: 100, text: '', fontId: 'sans', size: 10,
  color: { r: 0, g: 0, b: 0 }, align: 'left', lineHeight: 1.2, ...over,
})
const nowhere = { page: 1, total: 1 }

test('a tick box prints X for anything but empty and the ways of saying no', () => {
  for (const on of ['X', 'yes', 'true', '1', 'Owner']) expect(isTicked(on)).toBe(true)
  for (const off of ['', ' ', 'false', 'No', '0', 'off']) expect(isTicked(off)).toBe(false)
  expect(fieldText({ kind: 'tick' }, 'true', () => undefined, nowhere)).toBe('X')
  expect(fieldText({ kind: 'tick' }, '', () => undefined, nowhere)).toBe('')
})

test('a date box prints the part of the day it is set to, 11th to 13th included', () => {
  const day = '2026-11-03'
  expect(['full', 'long', 'day', 'dayOrdinal', 'month', 'monthNumber', 'monthDay', 'year', 'yearShort'].map((p) => formatDatePart(day, p as never)))
    .toEqual(['11/03/2026', 'November 3, 2026', '3', '3rd', 'November', '11', 'November 3', '2026', '26'])
  expect(['2026-11-11', '2026-11-12', '2026-11-13', '2026-11-22'].map((d) => formatDatePart(d, 'dayOrdinal'))).toEqual(['11th', '12th', '13th', '22nd'])
})

test('a day is read as written, never moved into a time zone; anything else is no day', () => {
  expect(readDay('2026-11-20T00:00:00.000Z')).toBe('2026-11-20')
  expect(readDay('11/20/2026')).toBe('2026-11-20')
  expect(readDay('2026-02-30')).toBeNull()
  expect(readDay('TBD')).toBeNull()
})

test('a page number box words its page, the count, or both', () => {
  expect([undefined, 'total', 'pageOfTotal', 'full'].map((p) => pageNumberText(p as never, 2, 5))).toEqual(['2', '5', '2 of 5', 'Page 2 of 5'])
})

test('resolveFields: a date typed once fills the boxes that read it, page numbers count every printed page', () => {
  const slots = [
    box({ id: 'date', text: '2026-11-20' }),
    box({ id: 'day', field: { kind: 'date', part: 'dayOrdinal', from: 'date' } }),
    box({ id: 'month', field: { kind: 'date', part: 'month', from: 'date' } }),
    box({ id: 'pg', field: { kind: 'pageNumber', part: 'pageOfTotal' } }),
    box({ id: 'pg@1', page: 1, field: { kind: 'pageNumber', part: 'pageOfTotal' } }),
    box({ id: 'logo', text: 'ignored', field: { kind: 'image', src: 'data:image/png;base64,x' } }),
  ]
  expect(resolveFields(slots, 2).map((s) => s.text)).toEqual(['2026-11-20', '20th', 'November', '1 of 2', '2 of 2', ''])
})

test('a field is saved with the layout and read back from it', () => {
  const field = { kind: 'date', part: 'year', from: 'x' } as const
  const layout = toLayout('f', [box({ id: 'y', field })], { y: 'Year' }, 'now')
  expect(layout.slots[0]!.field).toEqual(field)
  expect(toSlots(layout)[0]!.field).toEqual(field)
})

// --- Backgrounds saved with the layout, for the slot service ---

import { tableCellFill, tableCells } from '../src/document/table.js'
import { slotPaints } from '../src/render/pdf.js'
import { createFontMetrics } from '../src/layout/metrics.js'
import { FONT_FILES } from '../src/fonts/registry.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

test("a table's cells carry its look's backgrounds: header, rows, every second body row striped", () => {
  const grey = { r: 0.9, g: 0.9, b: 0.9 }
  const white = { r: 1, g: 1, b: 1 }
  const look = { header: true, headerFill: grey, rowFill: white, striped: true }
  expect([0, 1, 2, 3].map((row) => tableCellFill(look, row))).toEqual([grey, white, { r: 245 / 255, g: 245 / 255, b: 248 / 255 }, white])
  expect(tableCellFill(undefined, 0)).toBeUndefined()
  const table = { id: 't', name: 'T', page: 0, x: 0, y: 700, columns: [{ key: 'a', name: 'A', width: 50 }], rowHeights: [20, 20], style: { fontId: 'sans', size: 10, color: { r: 0, g: 0, b: 0 }, align: 'left', lineHeight: 1.2 }, look } as never
  expect(tableCells(table).map((c) => c.fill)).toEqual([grey, white])
})

test('slotPaints: a filled box is painted as big as the editor draws it, tied to its box', () => {
  const sans = createFontMetrics(new Uint8Array(readFileSync(fileURLToPath(new URL(`../src/fonts/files/${FONT_FILES.sans}`, import.meta.url)))))
  const red = { r: 1, g: 0, b: 0 }
  const paints = slotPaints([box({ id: 'a', fill: red, height: 40 }), box({ id: 'b' })], () => sans)
  expect(paints).toEqual([{ page: 0, x: 0, y: 700, width: 100, height: 40, color: red, slotId: 'a' }])
})
