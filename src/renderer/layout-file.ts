/**
 * Per-workspace canvas layout, persisted as JSON by the main process
 * (<project>/.cog/layout.json, or userData/layouts/<tabId>.json when unbound).
 *
 * One file per workspace holds everything the user arranged there: every
 * window's position and size (agents AND panels), the canvas viewport, and the
 * Mosaic split tree. The renderer keeps an in-memory copy per tab, hydrated
 * synchronously on first use (so the first render already has it), and writes
 * changes back debounced.
 *
 * Window keys are tab-independent so a workspace reopened under a new tab id
 * still finds its layout: `panel:<type>`, `agent:<id>`, `name:<agent name>`
 * (the name key lets a re-spawned agent with the same name land where its
 * predecessor was).
 *
 * The first time a workspace has no file yet, its mosaic/viewport/bounds are
 * seeded from the old localStorage stores, so existing layouts carry over.
 */
import type { WorkspaceLayout } from '../shared/types'
import { DEFAULT_MOSAIC_STATE, mosaicStore as legacyMosaicStore, type MosaicStore, type MosaicTabState } from './mosaic-store'
import { viewportStore as legacyViewportStore, type ViewportStore, type Viewport } from './viewport-store'
import { loadWindowBounds as legacyLoadBounds, type Bounds } from './window-layout'
import { isMosaicNode } from './mosaic-tree'
import { getPanelType } from './panel-ids'

export interface LayoutBackend {
  load(tabId: string): WorkspaceLayout | null
  save(tabId: string, layout: WorkspaceLayout): void
}

export interface LegacyLayoutSource {
  mosaic(tabId: string): MosaicTabState | null
  viewport(tabId: string): Viewport | null
  bounds(windowId: string): Bounds | null
}

/** Stable, tab-independent keys for a window (most specific first). */
export function windowKeys(windowId: string, agentName?: string): string[] {
  const panel = getPanelType(windowId)
  if (panel) return [`panel:${panel}`]
  const keys = [`agent:${windowId}`]
  if (agentName) keys.push(`name:${agentName.trim().toLowerCase()}`)
  return keys
}

const emptyLayout = (): WorkspaceLayout => ({ version: 1, windows: {}, viewport: null, mosaic: null })

export interface LayoutFileStore {
  /** Saved bounds for a window in a tab, or null. */
  windowBounds(tabId: string, windowId: string, agentName?: string): Bounds | null
  /** Merge the current bounds of some windows into the tab's layout. */
  saveWindows(tabId: string, wins: Array<{ id: string; agentName?: string; bounds: Bounds }>): void
  mosaic: MosaicStore
  viewport: ViewportStore
  /** Drop a closed tab from memory (its file stays, for when the folder is reopened). */
  forget(tabId: string): void
  /** Write every pending change now. */
  flush(): void
}

export function createLayoutFileStore(
  backend: LayoutBackend,
  legacy: LegacyLayoutSource | null,
  opts: { debounceMs?: number; schedule?: (fn: () => void, ms: number) => unknown; cancel?: (h: unknown) => void } = {}
): LayoutFileStore {
  const debounceMs = opts.debounceMs ?? 400
  const schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms))
  const cancel = opts.cancel ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
  const cache = new Map<string, WorkspaceLayout>()
  const seededFromLegacy = new Set<string>()
  const timers = new Map<string, unknown>()

  const get = (tabId: string): WorkspaceLayout => {
    let l = cache.get(tabId)
    if (l) return l
    let loaded: WorkspaceLayout | null = null
    try { loaded = backend.load(tabId) } catch { loaded = null }
    if (loaded) {
      l = { ...emptyLayout(), ...loaded, windows: { ...(loaded.windows || {}) } }
    } else {
      l = emptyLayout()
      if (legacy) {
        seededFromLegacy.add(tabId)
        l.mosaic = legacy.mosaic(tabId)
        l.viewport = legacy.viewport(tabId)
      }
    }
    cache.set(tabId, l)
    return l
  }

  const writeNow = (tabId: string): void => {
    timers.delete(tabId)
    const l = cache.get(tabId)
    if (l) {
      try { backend.save(tabId, l) } catch { /* non-fatal: layout just won't persist */ }
    }
  }

  const update = (tabId: string, fn: (l: WorkspaceLayout) => WorkspaceLayout): void => {
    cache.set(tabId, fn(get(tabId)))
    const prev = timers.get(tabId)
    if (prev !== undefined) cancel(prev)
    timers.set(tabId, schedule(() => writeNow(tabId), debounceMs))
  }

  const mosaic: MosaicStore = {
    load(tabId) {
      const m = get(tabId).mosaic
      if (!m) return { ...DEFAULT_MOSAIC_STATE }
      return {
        mode: m.mode === 'mosaic' ? 'mosaic' : 'canvas',
        tree: isMosaicNode(m.tree) ? m.tree : null,
        maximizedId: typeof m.maximizedId === 'string' ? m.maximizedId : null
      }
    },
    save(tabId, s) {
      update(tabId, l => ({ ...l, mosaic: { mode: s.mode, tree: s.tree, maximizedId: s.maximizedId } }))
    },
    remove(tabId) { forget(tabId) }
  }

  const viewport: ViewportStore = {
    load(tabId) {
      const v = get(tabId).viewport
      return v ? { zoom: v.zoom, panX: v.panX, panY: v.panY } : null
    },
    save(tabId, vp) {
      const cur = get(tabId).viewport
      if (cur && cur.zoom === vp.zoom && cur.panX === vp.panX && cur.panY === vp.panY) return
      update(tabId, l => ({ ...l, viewport: { zoom: vp.zoom, panX: vp.panX, panY: vp.panY } }))
    },
    remove(tabId) { forget(tabId) }
  }

  function forget(tabId: string): void {
    const t = timers.get(tabId)
    if (t !== undefined) { cancel(t); writeNow(tabId) }
    cache.delete(tabId)
    seededFromLegacy.delete(tabId)
  }

  return {
    windowBounds(tabId, windowId, agentName) {
      const wins = get(tabId).windows
      for (const k of windowKeys(windowId, agentName)) {
        const b = wins[k]
        if (b) return { ...b }
      }
      // No file entry yet: fall back to the old per-agent localStorage bounds.
      return legacy && seededFromLegacy.has(tabId) ? legacy.bounds(windowId) : null
    },
    saveWindows(tabId, list) {
      const cur = get(tabId).windows
      const changed = list.some(({ id, agentName, bounds }) => windowKeys(id, agentName).some(k => {
        const b = cur[k]
        return !b || b.x !== bounds.x || b.y !== bounds.y || b.width !== bounds.width || b.height !== bounds.height
      }))
      if (!changed) return
      update(tabId, l => {
        const windows = { ...l.windows }
        for (const { id, agentName, bounds } of list) {
          for (const k of windowKeys(id, agentName)) windows[k] = { ...bounds }
        }
        return { ...l, windows }
      })
    },
    mosaic,
    viewport,
    forget,
    flush() {
      for (const [tabId, t] of [...timers]) { cancel(t); writeNow(tabId) }
    }
  }
}

// ── Default instance (Electron renderer) ─────────────────────────────────────

const api = typeof window !== 'undefined' ? (window as any).electronAPI : undefined

const ipcBackend: LayoutBackend = {
  load: (tabId) => (api?.loadLayoutSync ? api.loadLayoutSync(tabId) : null),
  save: (tabId, layout) => { api?.saveLayout?.(tabId, layout) }
}

const legacySource: LegacyLayoutSource = {
  mosaic: (tabId) => {
    const m = legacyMosaicStore.load(tabId)
    return m.tree || m.mode !== 'canvas' ? m : null
  },
  viewport: (tabId) => legacyViewportStore.load(tabId),
  bounds: (id) => legacyLoadBounds(id)
}

export const layoutFile: LayoutFileStore = createLayoutFileStore(ipcBackend, legacySource)

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => layoutFile.flush())
}
