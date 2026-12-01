import { describe, it, expect, vi } from 'vitest'
import { createLayoutFileStore, windowKeys, type LayoutBackend, type LegacyLayoutSource } from './layout-file'
import type { WorkspaceLayout } from '../shared/types'

// Synchronous scheduler so debounced saves can be flushed deterministically.
function manualScheduler() {
  const pending = new Map<number, () => void>()
  let n = 0
  return {
    schedule: (fn: () => void) => { const id = ++n; pending.set(id, fn); return id },
    cancel: (h: unknown) => { pending.delete(h as number) },
    run: () => { const fns = [...pending.values()]; pending.clear(); fns.forEach(f => f()) }
  }
}

function memoryBackend(initial: Record<string, WorkspaceLayout> = {}) {
  const files: Record<string, WorkspaceLayout> = { ...initial }
  const backend: LayoutBackend = {
    load: vi.fn((tab: string) => files[tab] ?? null),
    save: vi.fn((tab: string, l: WorkspaceLayout) => { files[tab] = JSON.parse(JSON.stringify(l)) })
  }
  return { backend, files }
}

const B = { x: 10, y: 20, width: 600, height: 400 }

describe('windowKeys', () => {
  it('panels are keyed by type, independent of the tab suffix', () => {
    expect(windowKeys('__git__::tab-123')).toEqual(['panel:git'])
    expect(windowKeys('__git__')).toEqual(['panel:git'])
  })
  it('agents get an id key plus a name key', () => {
    expect(windowKeys('abc', 'Claude-Backend')).toEqual(['agent:abc', 'name:claude-backend'])
  })
})

describe('createLayoutFileStore', () => {
  it('saves windows debounced and restores them by id, name or panel type', () => {
    const s = manualScheduler()
    const { backend, files } = memoryBackend()
    const store = createLayoutFileStore(backend, null, s)
    store.saveWindows('tab-1', [
      { id: 'a1', agentName: 'Worker', bounds: B },
      { id: '__pinboard__::tab-1', bounds: { ...B, x: 999 } }
    ])
    expect(backend.save).not.toHaveBeenCalled()
    s.run()
    expect(files['tab-1'].windows['name:worker']).toEqual(B)

    // A fresh renderer (relaunch) reads it back from the file.
    const again = createLayoutFileStore(backend, null, s)
    expect(again.windowBounds('tab-1', 'a1')).toEqual(B)
    expect(again.windowBounds('tab-1', 'new-id', 'Worker')).toEqual(B)
    expect(again.windowBounds('tab-1', '__pinboard__::tab-9')?.x).toBe(999)
    expect(again.windowBounds('tab-1', 'other')).toBeNull()
  })

  it('does not rewrite the file when nothing moved', () => {
    const s = manualScheduler()
    const { backend } = memoryBackend()
    const store = createLayoutFileStore(backend, null, s)
    store.saveWindows('t', [{ id: 'a', bounds: B }]); s.run()
    store.saveWindows('t', [{ id: 'a', bounds: B }]); s.run()
    expect(backend.save).toHaveBeenCalledTimes(1)
  })

  it('persists viewport and mosaic in the same file', () => {
    const s = manualScheduler()
    const { backend, files } = memoryBackend()
    const store = createLayoutFileStore(backend, null, s)
    store.viewport.save('t', { zoom: 1.2, panX: 5, panY: 6 })
    store.mosaic.save('t', { mode: 'mosaic', tree: { kind: 'leaf', id: 'a1' }, maximizedId: null })
    s.run()
    expect(files.t.viewport).toEqual({ zoom: 1.2, panX: 5, panY: 6 })
    expect(files.t.mosaic?.mode).toBe('mosaic')
    const again = createLayoutFileStore(backend, null, s)
    expect(again.mosaic.load('t')).toEqual({ mode: 'mosaic', tree: { kind: 'leaf', id: 'a1' }, maximizedId: null })
  })

  it('seeds a workspace with no file from the legacy localStorage stores', () => {
    const s = manualScheduler()
    const { backend } = memoryBackend()
    const legacy: LegacyLayoutSource = {
      mosaic: () => ({ mode: 'mosaic', tree: { kind: 'leaf', id: 'x' }, maximizedId: null }),
      viewport: () => ({ zoom: 0.5, panX: 1, panY: 2 }),
      bounds: (id) => (id === 'old' ? B : null)
    }
    const store = createLayoutFileStore(backend, legacy, s)
    expect(store.viewport.load('t')).toEqual({ zoom: 0.5, panX: 1, panY: 2 })
    expect(store.mosaic.load('t').mode).toBe('mosaic')
    expect(store.windowBounds('t', 'old')).toEqual(B)
  })

  it('never consults legacy once a file exists', () => {
    const s = manualScheduler()
    const { backend } = memoryBackend({ t: { version: 1, windows: {}, viewport: null, mosaic: null } })
    const legacy: LegacyLayoutSource = { mosaic: vi.fn(() => null), viewport: vi.fn(() => null), bounds: vi.fn(() => B) }
    const store = createLayoutFileStore(backend, legacy, s)
    expect(store.windowBounds('t', 'old')).toBeNull()
    expect(legacy.bounds).not.toHaveBeenCalled()
  })

  it('forget flushes pending writes and drops the cache (file stays)', () => {
    const s = manualScheduler()
    const { backend, files } = memoryBackend()
    const store = createLayoutFileStore(backend, null, s)
    store.saveWindows('t', [{ id: 'a', bounds: B }])
    store.forget('t')
    expect(files.t.windows['agent:a']).toEqual(B)
  })
})
