import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { layoutFilePath, readLayout, sanitizeLayout, writeLayout } from './layout-store'

describe('layoutFilePath', () => {
  it('uses <project>/.cog/layout.json for a bound workspace', () => {
    expect(layoutFilePath('/ud', 'tab-1', '/proj')).toBe(path.join('/proj', '.cog', 'layout.json'))
  })
  it('falls back to userData/layouts/<tab>.json, with a safe file name', () => {
    expect(layoutFilePath('/ud', 'tab-../x', null)).toBe(path.join('/ud', 'layouts', 'tab-___x.json'))
  })
})

describe('sanitizeLayout', () => {
  it('drops malformed windows and viewport', () => {
    const l = sanitizeLayout({
      windows: { ok: { x: 1, y: 2, width: 3, height: 4 }, bad: { x: 'a' }, zero: { x: 0, y: 0, width: 0, height: 5 } },
      viewport: { zoom: NaN, panX: 0, panY: 0 },
      mosaic: { mode: 'weird', tree: 'a', maximizedId: 3 }
    })!
    expect(Object.keys(l.windows)).toEqual(['ok'])
    expect(l.viewport).toBeNull()
    expect(l.mosaic).toEqual({ mode: 'canvas', tree: 'a', maximizedId: null })
  })
  it('rejects non-objects', () => {
    expect(sanitizeLayout(null)).toBeNull()
    expect(sanitizeLayout('x')).toBeNull()
  })
})

describe('read/writeLayout', () => {
  it('round-trips through disk, creating .cog if needed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-layout-'))
    try {
      const file = layoutFilePath(dir, 't', dir)
      expect(readLayout(file)).toBeNull()
      expect(writeLayout(file, { windows: { 'agent:a': { x: 1, y: 2, width: 300, height: 200 } }, viewport: { zoom: 1, panX: 0, panY: 0 } })).toBe(true)
      expect(readLayout(file)).toEqual({
        version: 1,
        windows: { 'agent:a': { x: 1, y: 2, width: 300, height: 200 } },
        viewport: { zoom: 1, panX: 0, panY: 0 },
        mosaic: null
      })
      expect(fs.readdirSync(path.dirname(file)).filter(f => f.endsWith('.tmp'))).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
