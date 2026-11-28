import { createFontMetrics, describeUnsupportedCharacters, findUnsupportedSlots, normalizePdf, recordPages, renderPdf, resolveFields, slotPaints, tableIdOfCell, toSlots, type EditorDocument, type FontBytes, type FontId, type FontMetrics, type TemplateLayout } from '@pdf-slot/core'
import { JOB_BATCH_SIZE } from '@pdf-slot/core/contracts'
import { FatalJobError } from './fatal.js'
import { readAll } from '../blob/blobStore.js'
import { getFileMeta } from '../db/files.js'
import { getLayout, getValues } from '../db/layouts.js'
import { getJobItems, getJobRow, listDoneItemPaths, markItem, setJobStatus } from '../db/jobs.js'
import { getJobContext } from './context.js'
import { itemFileName, itemPath, recordToValues, zipPath } from './records.js'
import { zipStream } from './zip.js'

/**
 * What an error calls a box: its name, or for a table's cell the table's
 * name and the column -- never a raw id, and never a row number that would
 * only be the row on one continued page.
 */
function slotLabel(layout: TemplateLayout, slotId: string): string {
  const id = slotId.replace(/@\d+$/, '')
  const slot = layout.slots.find((s) => s.id === id)
  if (slot) return slot.name
  const tableId = tableIdOfCell(id)
  const table = tableId ? layout.tables?.find((t) => t.id === tableId) : undefined
  if (!table) return id
  const key = id.slice(id.indexOf(':') + 1)
  const column = table.columns.find((c) => c.key === key)
  return column ? `${table.name}, column ${column.name}` : table.name
}

/** Metrics are parsed from the font bytes once per process, not once per PDF. */
const metricsCache = new WeakMap<FontBytes, Record<FontId, FontMetrics>>()
function metricsFor(fonts: FontBytes): (id: FontId) => FontMetrics {
  let table = metricsCache.get(fonts)
  if (!table) {
    table = Object.fromEntries(Object.entries(fonts).map(([id, bytes]) => [id, createFontMetrics(bytes)])) as Record<FontId, FontMetrics>
    metricsCache.set(fonts, table)
  }
  return (id) => table![id]
}

export async function loadJob(jobId: string): Promise<{ batches: number[][] }> {
  const { db } = await getJobContext()
  const row = await getJobRow(db, jobId)
  if (!row) throw new FatalJobError(`Job ${jobId} does not exist`)
  await setJobStatus(db, jobId, { status: 'running' })
  const batches: number[][] = []
  for (let i = 0; i < row.total; i += JOB_BATCH_SIZE) batches.push(Array.from({ length: Math.min(JOB_BATCH_SIZE, row.total - i) }, (_, j) => i + j))
  return { batches }
}

async function loadTemplate(jobId: string): Promise<{ doc: EditorDocument; layout: TemplateLayout; template: Record<string, string> }> {
  const { db, blobs } = await getJobContext()
  const row = await getJobRow(db, jobId)
  if (!row) throw new FatalJobError(`Job ${jobId} does not exist`)
  const [file, layout] = await Promise.all([getFileMeta(db, row.fileId), getLayout(db, row.fileId)])
  if (!file || !layout) throw new FatalJobError(`File or layout for job ${jobId} is gone`)
  const object = await blobs.get(file.blobPath)
  if (!object) throw new FatalJobError(`Source bytes for ${row.fileId} are gone`)
  // What was typed into the boxes in the editor, if this job asked for it
  // to stand in where a record says nothing. Read once per batch, not per
  // record, and left empty otherwise so nothing prints that was not asked for.
  const template = row.fillFromTemplate ? (await getValues(db, row.fileId))?.values ?? {} : {}
  return { doc: await normalizePdf(await readAll(object.stream), row.fileId), layout, template }
}

export async function renderBatch(jobId: string, indices: number[]): Promise<void> {
  const ctx = await getJobContext()
  const [{ doc, layout, template }, fonts, items] = await Promise.all([loadTemplate(jobId), ctx.fonts(), getJobItems(ctx.db, jobId, indices)])
  const metrics = metricsFor(fonts)
  for (const { index, record, status } of items) {
    // A retry re-runs the whole job from the top, so this is reached again
    // with the same indices; items this call (or an earlier attempt at it)
    // already finished must not be re-rendered or re-marked. That skip is
    // what makes a retry cheap instead of a second full render.
    if (status !== 'pending') continue
    // The record wins wherever it says anything; the template fills the
    // rest, which is nothing at all unless this job asked for it.
    const values = { ...template, ...recordToValues(layout, record) }
    // A table set to continue prints the rows it has no room for on copies
    // of its page; everything else stays exactly as it was.
    let paged: ReturnType<typeof recordPages>
    try {
      paged = recordPages(
        layout,
        record,
        toSlots(layout, { fileId: layout.fileId, updatedAt: layout.updatedAt, values }),
        doc.pages.length,
      )
    } catch (err) {
      // One record that cannot be laid out fails on its own, never the batch.
      await markItem(ctx.db, jobId, index, { status: 'failed', error: err instanceof Error ? err.message : String(err) })
      continue
    }
    // Ticks, date parts and page numbers print what the editor's download
    // does, worked out by the same code once the pages are known; a
    // picture is drawn by the renderer.
    const { plan } = paged
    const slots = resolveFields(paged.slots, plan.pageOrder.length)
    const unsupported = findUnsupportedSlots(slots, metrics)
    if (unsupported.length > 0) {
      const names = unsupported.map((u) => `${slotLabel(layout, u.slotId)}: ${describeUnsupportedCharacters(u.characters)}`)
      await markItem(ctx.db, jobId, index, { status: 'failed', error: `Characters the font cannot draw -- ${names.join('; ')}` })
      continue
    }
    try {
      // The boxes' and cells' backgrounds, as the editor paints them.
      const bytes = await renderPdf(doc, slots, fonts, { pageOrder: plan.pageOrder, paints: slotPaints(slots, metrics) })
      await ctx.blobs.put(itemPath(jobId, index), bytes, 'application/pdf')
      await markItem(ctx.db, jobId, index, { status: 'done', pdfPath: itemPath(jobId, index) })
    } catch (err) {
      await markItem(ctx.db, jobId, index, { status: 'failed', error: err instanceof Error ? err.message : String(err) })
    }
  }
}

export async function finishJob(jobId: string): Promise<void> {
  const { db, blobs } = await getJobContext()
  const done = await listDoneItemPaths(db, jobId)
  if (done.length === 0) {
    await setJobStatus(db, jobId, { status: 'failed', error: 'No record could be rendered', finishedAt: new Date() })
    return
  }
  async function* entries() {
    for (const { index, pdfPath } of done) {
      const object = await blobs.get(pdfPath)
      if (object) yield { name: itemFileName(index), bytes: await readAll(object.stream) }
    }
  }
  await blobs.put(zipPath(jobId), zipStream(entries()), 'application/zip')
  await setJobStatus(db, jobId, { status: 'done', zipPath: zipPath(jobId), finishedAt: new Date() })
}
