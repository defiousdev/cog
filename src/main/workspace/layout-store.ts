import * as fs from 'fs'
import * as path from 'path'
import type { WorkspaceLayout } from '../../shared/types'

/**
 * Per-workspace canvas layout on disk.
 *
 * A workspace bound to a folder keeps it in <project>/.cog/layout.json, next to
 * its cog.db — so closing the tab and reopening the same folder (even as a new
 * tab id) brings the arrangement back. An unbound workspace falls back to
 * <userData>/layouts/<tabId>.json. Pure fs, no Electron — unit-testable.
 */

const MAX_WINDOWS = 500

export function layoutFilePath(userDataPath: string, tabId: string, projectPath: string | null): string {
  if (projectPath) return path.join(projectPath, '.cog', 'layout.json')
  const safe = tabId.replace(/[^A-Za-z0-9_-]/g, '_') || 'tab-default'
  return path.join(userDataPath, 'layouts', `${safe}.json`)
}

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n)
}

/** Validate untrusted JSON into a WorkspaceLayout, dropping anything malformed. */
export function sanitizeLayout(raw: unknown): WorkspaceLayout | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const windows: WorkspaceLayout['windows'] = {}
  if (o.windows && typeof o.windows === 'object') {
    let n = 0
    for (const [key, b] of Object.entries(o.windows as Record<string, unknown>)) {
      if (n >= MAX_WINDOWS) break
      if (!b || typeof b !== 'object') continue
      const w = b as Record<string, unknown>
      if (finite(w.x) && finite(w.y) && finite(w.width) && finite(w.height) && w.width > 0 && w.height > 0) {
        windows[key] = { x: w.x, y: w.y, width: w.width, height: w.height }
        n++
      }
    }
  }
  let viewport: WorkspaceLayout['viewport'] = null
  const v = o.viewport as Record<string, unknown> | null | undefined
  if (v && finite(v.zoom) && finite(v.panX) && finite(v.panY)) viewport = { zoom: v.zoom, panX: v.panX, panY: v.panY }
  let mosaic: WorkspaceLayout['mosaic'] = null
  const m = o.mosaic as Record<string, unknown> | null | undefined
  if (m && typeof m === 'object') {
    mosaic = {
      mode: m.mode === 'mosaic' ? 'mosaic' : 'canvas',
      tree: m.tree ?? null,
      maximizedId: typeof m.maximizedId === 'string' ? m.maximizedId : null
    }
  }
  return { version: 1, windows, viewport, mosaic }
}

export function readLayout(file: string): WorkspaceLayout | null {
  try {
    return sanitizeLayout(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    return null
  }
}

/** Atomic write (tmp + rename) so a crash mid-save never leaves half a file. */
export function writeLayout(file: string, layout: unknown): boolean {
  const clean = sanitizeLayout(layout)
  if (!clean) return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch (err: any) {
    console.error('[layout] failed to save', file, err?.message)
    return false
  }
}
