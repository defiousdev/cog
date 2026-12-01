import React, { useState, useCallback, useEffect, useMemo } from 'react'
import { TopBar } from './components/TopBar'
import { Workspace } from './components/Workspace'
import { MosaicView } from './components/MosaicView'
import { useMosaicState } from './hooks/useMosaicState'
import { leafIds } from './mosaic-tree'
import { SpawnDialog } from './components/SpawnDialog'
import { PresetDialog } from './components/PresetDialog'
import { BugReportDialog } from './components/BugReportDialog'
import { SettingsDialog } from './components/SettingsDialog'
import { HelpDialog } from './components/HelpDialog'
import { ProjectPickerDialog } from './components/ProjectPickerDialog'
import { useWindowManager, type BoundsResolver } from './hooks/useWindowManager'
import { deleteWindowBounds } from './window-layout'
import { layoutFile } from './layout-file'

const viewportStore = layoutFile.viewport
import { focusTerminal, terminalRegistry } from './components/TerminalWindow'
import { useAgents } from './hooks/useAgents'
import { killConfirmText } from './killed-agents'
import { UpdateNotice } from './components/UpdateNotice'
import { WhatsNewDialog } from './components/WhatsNewDialog'
import { EditAgentDialog } from './components/EditAgentDialog'
import type { AgentConfig, AgentGroup, RecentProject, WindowPosition, CanvasState, WorkspaceTab, TeamProposal, InboxMessage } from '../shared/types'
import { appearanceStore, motionStore } from './appearance-store'
import { AppearanceDrawer } from './components/AppearanceDrawer'
import { TeamProposalDialog } from './components/TeamProposalDialog'
import { Button, Icon } from './ui'
import { topVisibleWindow } from './window-stack'

declare const electronAPI: {
  getProject: () => Promise<RecentProject | null>
  onProjectChanged: (callback: (project: unknown) => void) => () => void
  [key: string]: any
}

const PINBOARD_ID = '__pinboard__'
const INFO_ID = '__info__'
const FILES_ID = '__files__'
const RAC_ID = '__rac__'
const USAGE_ID = '__usage__'
const GIT_ID = '__git__'
const SCHEDULES_ID = '__schedules__'
const TROLLBOX_ID = '__trollbox__'
const INBOX_ID = '__inbox__'
const BOARD_ID = '__board__'
const SKETCHPAD_TITLE = 'Sketchpad'
/** The Sketchpad's title before it lost its emoji: saved layouts may still carry it. */
const LEGACY_SKETCHPAD_TITLE = '\u{1F4D6} Sketchpad'

// Helpers for per-tab panel isolation
const PANEL_PREFIXES = [PINBOARD_ID, INFO_ID, FILES_ID, RAC_ID, USAGE_ID, GIT_ID, SCHEDULES_ID, TROLLBOX_ID, INBOX_ID, BOARD_ID]
const panelIdForTab = (base: string, tabId: string): string => `${base}::${tabId}`
const isPanelWindow = (id: string): boolean => PANEL_PREFIXES.some(p => id === p || id.startsWith(p + '::'))

// Top-left "root" label: the active workspace's bound folder name (so switching
// workspaces re-points the root), falling back to the app's project name.
const workspaceRootLabel = (tabs: WorkspaceTab[], activeTabId: string, fallback: string): string => {
  const ws = tabs.find(t => t.id === activeTabId)
  if (ws?.projectPath) {
    return ws.projectPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ws.name || fallback
  }
  return fallback
}

export function App(): React.ReactElement {
  const [tabs, setTabs] = useState<WorkspaceTab[]>([{ id: 'tab-default', name: 'Workspace 1' }])
  const [activeTabId, setActiveTabId] = useState('tab-default')
  const [pendingProposal, setPendingProposal] = useState<TeamProposal | null>(null)
  // One-time codes for orchestrator permission requests, shown only here.
  const [grantCodes, setGrantCodes] = useState<Record<string, string>>({})
  useEffect(() => window.electronAPI.onAgentControlGrantCode(({ proposalId, code }) => {
    if (proposalId && code) setGrantCodes(prev => ({ ...prev, [proposalId]: code }))
  }), [])
  const [inboxUnreadCount, setInboxUnreadCount] = useState(0)
  const [showSpawnDialog, setShowSpawnDialog] = useState(false)
  const [showPresetDialog, setShowPresetDialog] = useState(false)
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null)
  // Inline notice for a failed sleep/wake (the IPC result used to be dropped).
  const [sleepNotice, setSleepNotice] = useState<string | null>(null)
  useEffect(() => {
    if (!sleepNotice) return
    const t = setTimeout(() => setSleepNotice(null), 8000)
    return () => clearTimeout(t)
  }, [sleepNotice])
  const runSleepAction = useCallback((verb: 'sleep' | 'wake', id: string) => {
    const call = verb === 'sleep' ? window.electronAPI.sleepAgent(id) : window.electronAPI.wakeAgent(id)
    void call.then((res) => {
      if (!res.ok) setSleepNotice(`Could not ${verb === 'sleep' ? 'put the agent to sleep' : 'wake the agent'}: ${res.error}`)
    }).catch((err: unknown) => {
      setSleepNotice(`Could not ${verb === 'sleep' ? 'put the agent to sleep' : 'wake the agent'}: ${err instanceof Error ? err.message : String(err)}`)
    })
  }, [])
  const [showBugReport, setShowBugReport] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showHelpMcpTools, setShowHelpMcpTools] = useState(false)
  const [project, setProject] = useState<RecentProject | null>(null)
  const [projectLoading, setProjectLoading] = useState(true)
  const [showProjectPicker, setShowProjectPicker] = useState(false)
  const [links, setLinks] = useState<Array<{ from: string; to: string }>>([])
  const [groups, setGroups] = useState<AgentGroup[]>([])
  const [linkDraggingFrom, setLinkDraggingFrom] = useState<string | null>(null)
  const boundsResolverRef = React.useRef<BoundsResolver | null>(null)
  const {
    windows, zoom, pan,
    addWindow, addWindowAt, removeWindow, focusWindow, minimizeWindow,
    setZoom, setPan, applyViewport, setViewportSize,
    updateWindowPosition, updateWindowSize, zoomToFit
  } = useWindowManager(boundsResolverRef)
  const { agents, spawnAgent, killAgent, getStatusColor, killedAgents, refreshKilled, restoreAgent, forgetKilledAgent } = useAgents()
  // Every window (agent or panel) reopens where it was last left in its
  // workspace — see layout-file.ts (<project>/.cog/layout.json).
  boundsResolverRef.current = (id, tabId) =>
    layoutFile.windowBounds(tabId || activeTabId, id, agents.find(a => a.id === id)?.name)

  // Restore persisted workspaces (folder-bound tabs) on launch.
  useEffect(() => {
    void window.electronAPI.getTabs().then((persisted: WorkspaceTab[]) => {
      if (Array.isArray(persisted) && persisted.length) {
        setTabs(persisted)
        setActiveTabId(prev => persisted.some(t => t.id === prev) ? prev : persisted[0].id)
      }
    })
  }, [])

  // Filter windows to only those belonging to the active tab
  const tabWindows = windows.filter(w => w.tabId === activeTabId)

  // Per-tab Mosaic view (tiled alternative to the canvas).
  const { mosaic, tree: mosaicTree, maximizedId: mosaicMaximizedId, updateMosaic, focusedPaneId, setFocusedPaneId } =
    useMosaicState(activeTabId, tabWindows.map(w => w.id))
  const toggleViewMode = useCallback(() => {
    updateMosaic({ mode: mosaic.mode === 'mosaic' ? 'canvas' : 'mosaic' })
  }, [updateMosaic, mosaic.mode])

  // The one way to focus a Mosaic pane (click, shortcuts, pills, panels; see focusInView): highlight
  // it and give its terminal the keyboard. Never focusWindow, which is canvas
  // state (un-minimizes, raises zIndex). The terminal is focused on the next
  // frame, after a header press has finished moving focus to the page.
  const focusPane = useCallback((id: string) => {
    setFocusedPaneId(id)
    requestAnimationFrame(() => focusTerminal(id))
  }, [setFocusedPaneId])

  // Focus a window in whichever view is showing: canvas raises/un-minimizes it
  // (focusWindow); Mosaic focuses its pane and leaves canvas state alone. While
  // a pane is maximized the others are hidden, so going to another of the
  // tab's panes makes it the maximized one.
  const focusInView = useCallback((id: string) => {
    if (mosaic.mode !== 'mosaic') { focusWindow(id); return }
    if (mosaicMaximizedId !== null && id !== mosaicMaximizedId && leafIds(mosaicTree).includes(id)) {
      updateMosaic({ maximizedId: id })
    }
    focusPane(id)
  }, [mosaic.mode, mosaicMaximizedId, mosaicTree, focusWindow, updateMosaic, focusPane])

  // Panes remount when the tree changes shape, a pane is (un)maximized or the
  // view switches to Mosaic, and the remounted terminal has lost the keyboard:
  // give it back to the focused pane, unless the user is typing in a field.
  const focusedPaneRef = React.useRef(focusedPaneId)
  focusedPaneRef.current = focusedPaneId
  useEffect(() => {
    if (mosaic.mode !== 'mosaic') return
    const raf = requestAnimationFrame(() => {
      const id = focusedPaneRef.current
      const active = document.activeElement
      const typing = active instanceof HTMLElement && !active.closest('.xterm') &&
        (active.matches('input, textarea, select') || active.isContentEditable)
      if (id && !typing) focusTerminal(id)
    })
    return () => cancelAnimationFrame(raf)
  }, [mosaic.mode, mosaicTree, mosaicMaximizedId])

  // ── Per-tab viewport ───────────────────────────────────────────────────────
  // Each tab lays its windows out in its own region of the canvas, so the view
  // must follow the tab: restore the remembered viewport on switch, or fit the
  // tab's windows when nothing is remembered yet (first visit, fresh install).
  const latestViewport = React.useRef({ zoom, pan })
  latestViewport.current = { zoom, pan }
  const [autoFitTab, setAutoFitTab] = useState<string | null>(null)
  const [fitRequest, setFitRequest] = useState(0)

  useEffect(() => {
    const saved = viewportStore.load(activeTabId)
    if (saved) {
      applyViewport(saved)
      setAutoFitTab(null)
    } else {
      setAutoFitTab(activeTabId)
      setFitRequest(0) // a request left over from another tab must not fire here
    }
    return () => {
      // Leaving this tab: remember where it was left.
      const { zoom: z, pan: p } = latestViewport.current
      viewportStore.save(activeTabId, { zoom: z, panX: p.x, panY: p.y })
    }
  }, [activeTabId, applyViewport])

  // Keep the active tab's viewport persisted as the user pans/zooms (debounced)
  // so a relaunch lands on the same view.
  useEffect(() => {
    const t = setTimeout(() => {
      viewportStore.save(activeTabId, { zoom, panX: pan.x, panY: pan.y })
    }, 400)
    return () => clearTimeout(t)
  }, [activeTabId, zoom, pan])

  // Fit as soon as the tab has windows, and again as more arrive (lazy respawn
  // adds them one by one) — until the user pans or zooms by hand.
  const tabWindowCount = tabWindows.filter(w => !w.minimized).length
  useEffect(() => {
    if (autoFitTab !== activeTabId || tabWindowCount === 0) return
    setFitRequest(n => n + 1)
  }, [autoFitTab, activeTabId, tabWindowCount])

  const userSetZoom = useCallback((level: number) => {
    setAutoFitTab(null)
    setZoom(level)
  }, [setZoom])
  const userSetPan = useCallback((x: number, y: number) => {
    setAutoFitTab(null)
    setPan(x, y)
  }, [setPan])

  // Terminals outlive their React components (tab switches unmount them) and
  // are torn down here, once the agent's window is actually gone — closed,
  // killed remotely, or removed with its tab.
  const knownWindowIds = React.useRef<Set<string>>(new Set())
  useEffect(() => {
    const current = new Set(windows.map(w => w.id))
    for (const id of knownWindowIds.current) {
      if (!current.has(id)) terminalRegistry.dispose(id)
    }
    knownWindowIds.current = current
  }, [windows])

  const pinboardOpen = tabWindows.some(w => w.id === panelIdForTab(PINBOARD_ID, activeTabId))
  const infoOpen = tabWindows.some(w => w.id === panelIdForTab(INFO_ID, activeTabId))
  const filesOpen = tabWindows.some(w => w.id === panelIdForTab(FILES_ID, activeTabId))
  const racOpen = tabWindows.some(w => w.id === panelIdForTab(RAC_ID, activeTabId))
  const usageOpen = tabWindows.some(w => w.id === panelIdForTab(USAGE_ID, activeTabId))
  const gitOpen = tabWindows.some(w => w.id === panelIdForTab(GIT_ID, activeTabId))
  const schedulesOpen = tabWindows.some(w => w.id === panelIdForTab(SCHEDULES_ID, activeTabId))
  const trollboxOpen = tabWindows.some(w => w.id === panelIdForTab(TROLLBOX_ID, activeTabId))
  const inboxOpen = tabWindows.some(w => w.id === panelIdForTab(INBOX_ID, activeTabId))
  const boardOpen = tabWindows.some(w => w.id === panelIdForTab(BOARD_ID, activeTabId))

  const handleSpawn = useCallback(async (config: Omit<AgentConfig, 'id'>) => {
    setShowSpawnDialog(false)
    const configWithTab = { ...config, tabId: activeTabId }
    const agentId = await spawnAgent(configWithTab)
    addWindow(agentId, `${config.name} (${config.cli})`, getStatusColor('idle'), activeTabId)
  }, [spawnAgent, addWindow, getStatusColor, activeTabId])

  // Shared preset-apply: spawns each agent + restores window/panel positions.
  // Used by both the PresetDialog Load button and the Stream Deck preset keys.
  const applyPreset = useCallback((
    configs: Omit<AgentConfig, 'id'>[],
    savedWindows: WindowPosition[],
    savedCanvas: CanvasState
  ) => {
    const posMap = new Map<string, WindowPosition>()
    for (const wp of savedWindows) posMap.set(wp.agentName, wp)
    if (savedCanvas) {
      setZoom(savedCanvas.zoom)
      setPan(savedCanvas.panX, savedCanvas.panY)
    }
    const panelTitleToId: Record<string, string> = {
      'Pinboard': PINBOARD_ID,
      'Info Channel': INFO_ID,
      'Files': FILES_ID,
      'R.A.C.': RAC_ID,
      'Usage': USAGE_ID,
      [SKETCHPAD_TITLE]: BOARD_ID,
      [LEGACY_SKETCHPAD_TITLE]: BOARD_ID,
    }
    for (const wp of savedWindows) {
      const panelBase = panelTitleToId[wp.agentName]
      if (panelBase) {
        const id = panelIdForTab(panelBase, activeTabId)
        const title = wp.agentName === LEGACY_SKETCHPAD_TITLE ? SKETCHPAD_TITLE : wp.agentName
        addWindowAt(id, title, wp.x, wp.y, wp.width, wp.height, undefined, activeTabId)
      }
    }
    configs.forEach(async (config) => {
      const configWithTab = { ...config, tabId: activeTabId }
      const agentId = await spawnAgent(configWithTab)
      const title = `${config.name} (${config.cli})`
      const pos = posMap.get(title)
      if (pos) {
        addWindowAt(agentId, title, pos.x, pos.y, pos.width, pos.height, getStatusColor('idle'), activeTabId)
      } else {
        addWindow(agentId, title, getStatusColor('idle'), activeTabId)
      }
    })
  }, [setZoom, setPan, addWindowAt, addWindow, spawnAgent, getStatusColor, activeTabId])

  // Stream Deck preset-key handler: fetch the preset, prompt for a working
  // directory (mirrors the existing PresetDialog cwd-override flow), then apply.
  useEffect(() => {
    const off = window.electronAPI.onStreamDeckRunPreset(async (name) => {
      try {
        const preset = await window.electronAPI.loadPreset(name)
        const cwd = await window.electronAPI.browseDirectory('')
        if (!cwd) return // user canceled the folder picker
        const configs = preset.agents.map(({ id: _id, ...rest }: AgentConfig) => ({
          ...rest,
          cwd,
        }))
        const savedWindows: WindowPosition[] = preset.windows || []
        const savedCanvas: CanvasState = preset.canvas || { zoom: 1, panX: 0, panY: 0 }
        applyPreset(configs, savedWindows, savedCanvas)
      } catch (err) {
        console.warn('[streamdeck] preset load failed:', err)
      }
    })
    return () => off()
  }, [applyPreset])

  const handleCreateTab = useCallback(async () => {
    // A new workspace binds to a project folder — pick it up front so each
    // workspace is a real "team on a folder", not an empty tab.
    const res = await window.electronAPI.pickTabFolder()
    if (res?.canceled || !res?.workspace) return
    const tab = res.workspace
    setTabs(prev => [...prev, tab])
    setActiveTabId(tab.id)
    await window.electronAPI.setActiveTab(tab.id)
  }, [])

  const handleCloseTab = useCallback(async (tabId: string) => {
    if (tabs.length <= 1) return
    await window.electronAPI.closeTab(tabId)
    layoutFile.forget(tabId)
    setTabs(prev => prev.filter(t => t.id !== tabId))
    if (activeTabId === tabId) {
      const remaining = tabs.filter(t => t.id !== tabId)
      setActiveTabId(remaining[0]?.id || 'tab-default')
    }
  }, [tabs, activeTabId])

  const handleRenameTab = useCallback(async (tabId: string, name: string) => {
    await window.electronAPI.renameTab(tabId, name)
    setTabs(prev => prev.map(t => t.id === tabId ? { ...t, name } : t))
  }, [])

  const handleSwitchTab = useCallback((tabId: string) => {
    setActiveTabId(tabId)
    void window.electronAPI.setActiveTab(tabId)
  }, [])

  const tabAgents = agents.filter(a => !a.tabId || a.tabId === activeTabId)

  // Focused agent for the appearance drawer: the focused Mosaic pane, or in
  // Canvas the visible window with the highest zIndex (what focusWindow raises).
  // Panel windows have no agent, so they resolve to undefined.
  const focusedWindowId = mosaic.mode === 'mosaic'
    ? (mosaicMaximizedId ?? focusedPaneId ?? undefined)
    : topVisibleWindow(tabWindows)?.id
  const focusedAgentName = tabAgents.find(a => a.id === focusedWindowId)?.name
  const focusedAgent = useMemo(
    () => (focusedAgentName ? { name: focusedAgentName } : undefined),
    [focusedAgentName]
  )

  const handleClose = useCallback(async (windowId: string) => {
    // Panel windows just get removed, no agent to kill
    if (isPanelWindow(windowId)) {
      removeWindow(windowId)
      return
    }
    // R.A.C. agents: release the rental instead of killing a PTY
    const agent = agents.find(a => a.id === windowId)
    if (agent && agent.name.startsWith('rac-')) {
      closedRacAgents.current.add(windowId)
      const sessions = await window.electronAPI.racGetSessions()
      const session = sessions.find((s: any) => s.agentorch_agent === agent.name)
      if (session) {
        await window.electronAPI.racRelease(session.session_id)
      }
      deleteWindowBounds(windowId)
      removeWindow(windowId)
      return
    }
    if (!window.confirm(killConfirmText(agent?.name ?? windowId))) return
    await killAgent(windowId)
    // Deliberately closed → forget its saved layout so it doesn't linger.
    deleteWindowBounds(windowId)
    removeWindow(windowId)
  }, [killAgent, removeWindow, agents])

  const handleAgentPillClick = useCallback((agentId: string) => {
    focusInView(agentId)
  }, [focusInView])

  const handleClearContext = useCallback(async (agentId: string) => {
    await window.electronAPI.clearAgentContext(agentId)
  }, [])

  const togglePinboard = useCallback(() => {
    const id = panelIdForTab(PINBOARD_ID, activeTabId)
    if (pinboardOpen) { removeWindow(id) } else { addWindow(id, 'Pinboard', undefined, activeTabId) }
  }, [pinboardOpen, addWindow, removeWindow, activeTabId])

  const toggleInfo = useCallback(() => {
    const id = panelIdForTab(INFO_ID, activeTabId)
    if (infoOpen) { removeWindow(id) } else { addWindow(id, 'Info Channel', undefined, activeTabId) }
  }, [infoOpen, addWindow, removeWindow, activeTabId])

  const toggleFiles = useCallback(() => {
    const id = panelIdForTab(FILES_ID, activeTabId)
    if (filesOpen) { removeWindow(id) } else { addWindow(id, 'Files', undefined, activeTabId) }
  }, [filesOpen, addWindow, removeWindow, activeTabId])

  const toggleRac = useCallback(() => {
    const id = panelIdForTab(RAC_ID, activeTabId)
    if (racOpen) { removeWindow(id) } else { addWindow(id, 'R.A.C.', undefined, activeTabId) }
  }, [racOpen, addWindow, removeWindow, activeTabId])

  const toggleUsage = useCallback(() => {
    const id = panelIdForTab(USAGE_ID, activeTabId)
    if (usageOpen) { removeWindow(id) } else { addWindow(id, 'Usage', undefined, activeTabId) }
  }, [usageOpen, addWindow, removeWindow, activeTabId])

  const toggleGit = useCallback(() => {
    const id = panelIdForTab(GIT_ID, activeTabId)
    if (gitOpen) { removeWindow(id) } else { addWindow(id, 'Git', undefined, activeTabId) }
  }, [gitOpen, addWindow, removeWindow, activeTabId])

  const toggleSchedules = useCallback(() => {
    const id = panelIdForTab(SCHEDULES_ID, activeTabId)
    if (schedulesOpen) { removeWindow(id) } else { addWindow(id, 'Schedules', undefined, activeTabId) }
  }, [schedulesOpen, addWindow, removeWindow, activeTabId])

  const toggleTrollbox = useCallback(() => {
    const id = panelIdForTab(TROLLBOX_ID, activeTabId)
    if (trollboxOpen) { removeWindow(id) } else { addWindow(id, 'Trollbox', undefined, activeTabId) }
  }, [trollboxOpen, addWindow, removeWindow, activeTabId])

  const toggleInbox = useCallback(() => {
    const id = panelIdForTab(INBOX_ID, activeTabId)
    if (inboxOpen) { removeWindow(id) } else { addWindow(id, 'Inbox', undefined, activeTabId) }
  }, [inboxOpen, addWindow, removeWindow, activeTabId])

  // Terminal appearance drawer: open state is remembered across launches.
  const [appearanceOpen, setAppearanceOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('cog.appearanceDrawer') === '1' } catch { return false }
  })
  const setAppearanceDrawer = useCallback((open: boolean, returnFocus = false) => {
    setAppearanceOpen(open)
    try { localStorage.setItem('cog.appearanceDrawer', open ? '1' : '0') } catch { /* storage unavailable */ }
    if (!open && returnFocus) requestAnimationFrame(() => document.getElementById('appearance-toggle')?.focus())
  }, [])

  const toggleBoard = useCallback(() => {
    const id = panelIdForTab(BOARD_ID, activeTabId)
    if (boardOpen) { removeWindow(id) } else { addWindow(id, SKETCHPAD_TITLE, undefined, activeTabId) }
  }, [boardOpen, addWindow, removeWindow, activeTabId])

  // Load links & groups when the project OR the active tab changes — each
  // workspace tab has its own hub (and group manager), so the previous tab's
  // links are stale the moment we switch.
  useEffect(() => {
    if (!project) return
    window.electronAPI.getLinks().then(setLinks)
    window.electronAPI.getGroups().then(setGroups)
  }, [project, activeTabId])

  useEffect(() => {
    void appearanceStore.load()
    void motionStore.load()
  }, [])

  // Listen for team proposals: surface modal as soon as the orchestrator submits.
  // On startup, also pull any pending proposals that landed before the renderer
  // was ready (so a proposal posted while the app was closed isn't lost).
  useEffect(() => {
    let mounted = true
    window.electronAPI.proposalsListPending().then(list => {
      if (mounted && list.length > 0 && !pendingProposal) {
        setPendingProposal(list[0])
      }
    })
    const off = window.electronAPI.onProposalAdded((proposal) => {
      // Show newest pending. If a modal is already open, defer — the user can
      // open the next one after dismissing the current.
      setPendingProposal(prev => prev ?? proposal)
    })
    // Auto-close the popup if the proposal it's showing gets resolved elsewhere
    // (approved/rejected from the inbox re-open, 3DS, or Telegram).
    const offResolved = window.electronAPI.onProposalResolved((resolved) => {
      setPendingProposal(prev => (prev && prev.id === resolved.id ? null : prev))
    })
    return () => { mounted = false; off(); offResolved() }
    // We only want this to run once per project mount; pendingProposal in
    // deps would cause re-subscription churn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project])

  // Open a window for any agent spawned outside the renderer flow (remote
  // workshop spawn dialog, or proposal-approve from mobile). Without this
  // the agent process exists and shows in the agent list but has no card
  // on the desktop canvas.
  useEffect(() => {
    const off = window.electronAPI.onAgentSpawnedRemote((info) => {
      const targetTab = info.tabId || activeTabId
      addWindow(info.agentId, `${info.name} (${info.cli})`, getStatusColor('idle'), targetTab)
    })
    return () => off()
  }, [addWindow, getStatusColor, activeTabId])

  // Remove the floating window when an agent is closed outside its own card
  // (orchestrator close_agents, streamdeck, etc.).
  useEffect(() => {
    const off = window.electronAPI.onAgentClosedRemote(({ agentId }) => removeWindow(agentId))
    return () => off()
  }, [removeWindow])

  // Track inbox unread count for the toolbar badge. Initial fetch + reactive
  // updates from the IPC events.
  useEffect(() => {
    if (!project) return
    const computeUnread = (msgs: InboxMessage[]) => {
      setInboxUnreadCount(msgs.filter(m => !m.readAt).length)
    }
    window.electronAPI.inboxList().then(computeUnread)
    const offAdd = window.electronAPI.onInboxMessageAdded(computeUnread)
    const offUpd = window.electronAPI.onInboxMessageUpdated(computeUnread)
    return () => { offAdd(); offUpd() }
  }, [project])

  // Grid layout for an approved team. 3-wide, row-major. Origin offset puts
  // the orchestrator (gridIndex 0) near the top-left of the visible canvas.
  // Window dimensions match the workspace's standard agent window (600x400)
  // with a 40px gutter on each axis.
  const layoutTeamInGrid = useCallback((spawned: Array<{ agentId: string; name: string; gridIndex: number }>) => {
    const COLS = 3
    const W = 600
    const H = 400
    const GUTTER_X = 40
    const GUTTER_Y = 40
    // Center the grid roughly at the workspace's view origin (-960, -200).
    // useWindowManager.addWindow uses canvas-space coords so absolute values
    // here land where you'd expect after panning to home.
    const ORIGIN_X = -((COLS - 1) * (W + GUTTER_X)) / 2 - W / 2  // ~-960
    const ORIGIN_Y = -H / 2 - 100  // slight upward bias
    for (const s of spawned) {
      const col = s.gridIndex % COLS
      const row = Math.floor(s.gridIndex / COLS)
      const x = ORIGIN_X + col * (W + GUTTER_X)
      const y = ORIGIN_Y + row * (H + GUTTER_Y)
      addWindowAt(s.agentId, s.name, x, y, W, H, getStatusColor('idle'), activeTabId)
    }
  }, [addWindowAt, getStatusColor, activeTabId])

  const handleAddLink = useCallback(async (from: string, to: string) => {
    const result = await window.electronAPI.addLink(from, to)
    if (result.groups) {
      setGroups(result.groups)
      const newLinks = await window.electronAPI.getLinks()
      setLinks(newLinks)
    }
  }, [])

  const handleRemoveLink = useCallback(async (from: string, to: string) => {
    const result = await window.electronAPI.removeLink(from, to)
    if (result.groups) {
      setGroups(result.groups)
      const newLinks = await window.electronAPI.getLinks()
      setLinks(newLinks)
    }
  }, [])

  const handleDisconnectAgent = useCallback(async (agentName: string) => {
    const currentLinks = await window.electronAPI.getLinks()
    for (const link of currentLinks) {
      if (link.from === agentName || link.to === agentName) {
        await handleRemoveLink(link.from, link.to)
      }
    }
  }, [handleRemoveLink])

  const handleKillFromMenu = useCallback(async (agentId: string) => {
    const name = agents.find(a => a.id === agentId)?.name ?? agentId
    if (!window.confirm(killConfirmText(name))) return
    await killAgent(agentId)
    removeWindow(agentId)
  }, [agents, killAgent, removeWindow])

  // Undo a kill: the main process respawns it (resuming its session) and the
  // window comes back through the usual agent-state update.
  const handleRestoreAgent = useCallback(async (agentId: string) => {
    const result = await restoreAgent(agentId)
    if (!result.ok) window.alert(`Could not restore the agent: ${result.error}`)
  }, [restoreAgent])

  const handleTopBarLinkDragStart = useCallback((agentName: string, e: React.MouseEvent) => {
    setLinkDraggingFrom(agentName)

    const handleUp = (ev: MouseEvent) => {
      setLinkDraggingFrom(null)
      // Find what agent pill we dropped on
      const target = document.elementFromPoint(ev.clientX, ev.clientY)
      const pillEl = target?.closest('[data-agent-name]') as HTMLElement | null
      if (pillEl) {
        const targetName = pillEl.getAttribute('data-agent-name')
        if (targetName && targetName !== agentName) {
          handleAddLink(agentName, targetName)
        }
      }
    }

    window.addEventListener('mouseup', handleUp, { once: true })
  }, [handleAddLink])

  // Keyboard shortcuts: Ctrl+1..9 to focus windows, Ctrl+Tab to cycle
  useEffect(() => {
    let currentFocusIdx = 0
    const inMosaic = mosaic.mode === 'mosaic'
    const handler = (e: KeyboardEvent) => {
      // Ctrl+Shift+M = toggle Canvas / Mosaic (once per press, not per auto-repeat)
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'm') {
        if (!e.repeat) toggleViewMode()
        e.preventDefault()
        return
      }
      // Mosaic panes in on-screen order (Ctrl+1..9 and Ctrl+Tab). While one is
      // maximized the others are not shown, so these switch the maximized pane
      // (focusInView).
      const paneIds = inMosaic ? leafIds(mosaicTree) : []
      if (e.ctrlKey && e.key >= '1' && e.key <= '9') {
        const idx = parseInt(e.key) - 1
        if (inMosaic) {
          if (paneIds[idx]) focusInView(paneIds[idx])
        } else if (tabWindows[idx]) {
          focusWindow(tabWindows[idx].id)
          currentFocusIdx = idx
        }
        e.preventDefault()
      }
      if (e.ctrlKey && e.key === 'Tab') {
        if (inMosaic) {
          // Cycle panes in tree order, starting after the focused one (the
          // maximized one while a pane is maximized).
          if (paneIds.length > 0) {
            const from = mosaicMaximizedId ?? focusedPaneId ?? ''
            focusInView(paneIds[(paneIds.indexOf(from) + 1) % paneIds.length])
          }
        } else if (tabWindows.length > 0) {
          currentFocusIdx = (currentFocusIdx + 1) % tabWindows.length
          focusWindow(tabWindows[currentFocusIdx].id)
        }
        e.preventDefault()
      }
      if (!inMosaic) {
        // Ctrl+0 = reset zoom
        if (e.ctrlKey && e.key === '0' && !e.shiftKey) {
          userSetZoom(1.0)
          userSetPan(0, 0)
          e.preventDefault()
        }
        // Ctrl+Shift+0 = fit all
        if (e.ctrlKey && e.key === ')') {
          zoomToFit(window.innerWidth, window.innerHeight - 44, activeTabId)
          e.preventDefault()
        }
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [tabWindows, focusWindow, focusInView, userSetZoom, userSetPan, zoomToFit, activeTabId, mosaic, mosaicTree, mosaicMaximizedId, focusedPaneId, toggleViewMode])

  useEffect(() => {
    electronAPI.getProject().then((p: RecentProject | null) => {
      setProject(p)
      setProjectLoading(false)
    })
    const unsub = electronAPI.onProjectChanged((p: unknown) => {
      setProject(p as RecentProject | null)
      setProjectLoading(false)
    })
    return unsub
  }, [])

  // Track R.A.C. agents we've manually closed/released so auto-create doesn't re-add them
  const closedRacAgents = React.useRef(new Set<string>())

  // Auto-create windows for agents that don't have one yet. The UI spawn flow
  // (handleSpawn) calls addWindow directly, but agents spawned from the MAIN
  // process — restart auto-respawn, remote/mobile spawn, and R.A.C. rentals —
  // never hit that path, so their windows must be created here from the agent
  // list. Each window opens in the agent's OWN tab. Closing a normal agent
  // window kills the agent (it leaves the registry), so a live agent with no
  // window is always one we should surface — no "deliberately closed" ambiguity
  // (except R.A.C., which we track separately since closing it only releases).
  useEffect(() => {
    for (const agent of agents) {
      if (windows.some(w => w.id === agent.id)) continue
      const isRac = agent.name.startsWith('rac-')
      if (isRac && closedRacAgents.current.has(agent.id)) continue
      const tab = agent.tabId || activeTabId
      const title = isRac ? `${agent.name} (R.A.C.)` : `${agent.name} (${agent.cli})`
      const color = isRac ? '#4a9eff' : getStatusColor(agent.status)
      // addWindow restores the workspace's saved bounds, else tiles it.
      addWindow(agent.id, title, color, tab)
    }
  }, [agents, windows, addWindow, activeTabId, getStatusColor])

  // Persist every window's position/size (agents AND panels) into its
  // workspace's layout file, debounced, so the arrangement survives restarts.
  useEffect(() => {
    const t = setTimeout(() => {
      const byTab = new Map<string, Array<{ id: string; agentName?: string; bounds: { x: number; y: number; width: number; height: number } }>>()
      for (const w of windows) {
        const tab = w.tabId || activeTabId
        const list = byTab.get(tab) ?? []
        list.push({
          id: w.id,
          agentName: agents.find(a => a.id === w.id)?.name,
          bounds: { x: w.x, y: w.y, width: w.width, height: w.height }
        })
        byTab.set(tab, list)
      }
      for (const [tab, list] of byTab) layoutFile.saveWindows(tab, list)
    }, 400)
    return () => clearTimeout(t)
  }, [windows, agents, activeTabId])

  // Mobile workshop drag/resize → apply window updates here
  useEffect(() => {
    const cleanup = window.electronAPI.onWorkshopWindowUpdate((update) => {
      if (update.x !== undefined && update.y !== undefined) {
        updateWindowPosition(update.id, update.x, update.y)
      }
      if (update.width !== undefined && update.height !== undefined) {
        updateWindowSize(update.id, update.width, update.height)
      }
    })
    return cleanup
  }, [updateWindowPosition, updateWindowSize])

  // Mobile workshop panel toggle → open/close panels here
  useEffect(() => {
    const cleanup = window.electronAPI.onWorkshopPanelToggle(({ type, action }) => {
      const baseById: Record<string, string> = {
        pinboard: PINBOARD_ID,
        info: INFO_ID,
        files: FILES_ID,
        rac: RAC_ID,
        usage: USAGE_ID,
        git: GIT_ID,
        schedules: SCHEDULES_ID,
        trollbox: TROLLBOX_ID,
        board: BOARD_ID,
      }
      const base = baseById[type]
      if (!base) return
      const id = panelIdForTab(base, activeTabId)
      const isOpen = windows.some(w => w.id === id)
      const titleByType: Record<string, string> = {
        pinboard: 'Pinboard',
        info: 'Info Channel',
        files: 'Files',
        rac: 'R.A.C.',
        usage: 'Usage',
        git: 'Git',
        schedules: 'Schedules',
        trollbox: 'Trollbox',
        board: SKETCHPAD_TITLE,
      }
      if (action === 'open' || (action === 'toggle' && !isOpen)) {
        if (isOpen) {
          focusInView(id)
        } else {
          addWindow(id, titleByType[type], undefined, activeTabId)
        }
      } else if (action === 'close' || (action === 'toggle' && isOpen)) {
        if (isOpen) removeWindow(id)
      }
    })
    return cleanup
  }, [windows, activeTabId, addWindow, removeWindow, focusInView])

  // Clear editingAgentId if the agent disappears (killed externally)
  useEffect(() => {
    if (editingAgentId && !agents.find(a => a.id === editingAgentId)) {
      setEditingAgentId(null)
    }
  }, [editingAgentId, agents])

  // Stream Deck → renderer panel hooks
  useEffect(() => {
    const unsubPanel = window.electronAPI.onStreamDeckOpenPanel((panel) => {
      const baseId =
        panel === 'inbox' ? INBOX_ID
        : panel === 'trollbox' ? TROLLBOX_ID
        // 'stale' tasks live in the pinboard panel (no separate stale panel exists).
        : panel === 'stale' ? PINBOARD_ID
        : null
      if (!baseId) return
      const id = panelIdForTab(baseId, activeTabId)
      const isOpen = tabWindows.some(w => w.id === id)
      if (!isOpen) {
        const title = panel === 'inbox' ? 'Inbox' : panel === 'trollbox' ? 'Trollbox' : 'Pinboard'
        addWindow(id, title, undefined, activeTabId)
      }
      focusInView(id)
    })
    const unsubFocus = window.electronAPI.onStreamDeckFocusAgent((name) => {
      // Agent windows are keyed by agent.id, but the bridge sends agent.name.
      // Find the agent in the registry → focus its window by id.
      const agent = agents.find(a => a.name === name)
      if (agent?.id) focusInView(agent.id)
    })
    const unsubRead = window.electronAPI.onStreamDeckMarkRead((kind) => {
      // Mark-read for inbox/trollbox. The renderer doesn't currently track unread
      // counts (that lives in panel components themselves), so this is a no-op for
      // now — main process surfaces 0 in getUnread() until the count plumbing is added.
      console.log('[streamdeck] mark-read requested for', kind, '(no-op until unread plumbing lands)')
    })
    const unsubToast = window.electronAPI.onStreamDeckToast((msg) => {
      // No toast system yet — log + window.alert as a stopgap so failures aren't silent.
      console.warn('[streamdeck toast]', msg)
    })
    return () => {
      unsubPanel()
      unsubFocus()
      unsubRead()
      unsubToast()
    }
  }, [agents, tabWindows, activeTabId, addWindow, focusInView])

  const handleProjectOpened = useCallback((p: RecentProject) => {
    setProject(p)
    setShowProjectPicker(false)
  }, [])

  return (
    <div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column' }}>
      {projectLoading ? null : !project ? (
        <ProjectPickerDialog isFullScreen onProjectOpened={handleProjectOpened} />
      ) : (
        <>
          <TopBar
            projectName={workspaceRootLabel(tabs, activeTabId, project.name)}
            onSwitchProject={() => setShowProjectPicker(true)}
            agents={tabAgents}
            onSpawnClick={() => setShowSpawnDialog(true)}
            onAgentClick={handleAgentPillClick}
            onClearContext={handleClearContext}
            onDisconnectAgent={handleDisconnectAgent}
            onKillAgent={handleKillFromMenu}
            killedAgents={killedAgents}
            onAgentMenuOpen={refreshKilled}
            onRestoreAgent={handleRestoreAgent}
            onForgetKilled={forgetKilledAgent}
            pinboardOpen={pinboardOpen}
            onTogglePinboard={togglePinboard}
            infoOpen={infoOpen}
            onToggleInfo={toggleInfo}
            filesOpen={filesOpen}
            onToggleFiles={toggleFiles}
            racOpen={racOpen}
            onToggleRac={toggleRac}
            usageOpen={usageOpen}
            onToggleUsage={toggleUsage}
            gitOpen={gitOpen}
            onToggleGit={toggleGit}
            schedulesOpen={schedulesOpen}
            onToggleSchedules={toggleSchedules}
            trollboxOpen={trollboxOpen}
            onToggleTrollbox={toggleTrollbox}
            inboxOpen={inboxOpen}
            onToggleInbox={toggleInbox}
            inboxUnreadCount={inboxUnreadCount}
            onPresetsClick={() => setShowPresetDialog(true)}
            onBugReport={() => setShowBugReport(true)}
            onSettingsClick={() => setShowSettings(true)}
            onHelpMcpToolsClick={() => setShowHelpMcpTools(true)}
            groups={groups}
            onLinkDragStart={handleTopBarLinkDragStart}
            linkDraggingFrom={linkDraggingFrom}
            tabs={tabs}
            activeTabId={activeTabId}
            onSwitchTab={handleSwitchTab}
            onCreateTab={handleCreateTab}
            onCloseTab={handleCloseTab}
            onRenameTab={handleRenameTab}
            boardOpen={boardOpen}
            onToggleBoard={toggleBoard}
            viewMode={mosaic.mode}
            onToggleViewMode={toggleViewMode}
            appearanceOpen={appearanceOpen}
            onToggleAppearance={() => setAppearanceDrawer(!appearanceOpen)}
          />
          <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
          {mosaic.mode === 'mosaic' ? (
          <MosaicView
            windows={tabWindows}
            agents={tabAgents}
            tabs={tabs}
            activeTabId={activeTabId}
            links={links}
            tree={mosaicTree}
            maximizedId={mosaicMaximizedId}
            focusedId={focusedPaneId}
            onTreeChange={tree => updateMosaic({ tree })}
            onMaximize={id => updateMosaic({ maximizedId: id })}
            onFocus={focusPane}
            onClose={handleClose}
            onSpawnClick={() => setShowSpawnDialog(true)}
          />
          ) : (
          <Workspace
            windows={tabWindows}
            agents={tabAgents}
            tabs={tabs}
            zoom={zoom}
            pan={pan}
            links={links}
            groups={groups}
            onAddLink={handleAddLink}
            onRemoveLink={handleRemoveLink}
            onSetZoom={userSetZoom}
            onSetPan={userSetPan}
            onZoomToFit={(w, h) => zoomToFit(w, h, activeTabId)}
            onViewportResize={setViewportSize}
            // Only while the tab still wants auto-fit: Workspace remounts when
            // leaving Mosaic and must not replay a stale request on mount.
            fitRequest={autoFitTab === activeTabId ? fitRequest : 0}
            onFocusWindow={focusWindow}
            onMinimizeWindow={minimizeWindow}
            onCloseWindow={handleClose}
            onDragStop={updateWindowPosition}
            onResizeStop={(id, x, y, w, h) => {
              updateWindowPosition(id, x, y)
              updateWindowSize(id, w, h)
            }}
            activeTabId={activeTabId}
            onEditAgent={(id) => setEditingAgentId(id)}
            onSleepAgent={(id) => runSleepAction('sleep', id)}
            onWakeAgent={(id) => runSleepAction('wake', id)}
          />
          )}
          <AppearanceDrawer
            open={appearanceOpen}
            onClose={() => setAppearanceDrawer(false, true)}
            focusedAgent={focusedAgent}
          />
          </div>
          {showSpawnDialog && (
            <SpawnDialog
              onSpawn={handleSpawn}
              onCancel={() => setShowSpawnDialog(false)}
            />
          )}
          {showPresetDialog && (
            <PresetDialog
              agents={tabAgents}
              windows={tabWindows}
              zoom={zoom}
              pan={pan}
              onLoadPreset={(configs, savedWindows, savedCanvas) => {
                setShowPresetDialog(false)
                applyPreset(configs, savedWindows, savedCanvas)
              }}
              onClose={() => setShowPresetDialog(false)}
            />
          )}
          {showBugReport && (
            <BugReportDialog onClose={() => setShowBugReport(false)} />
          )}
          {showSettings && (
            <SettingsDialog onClose={() => setShowSettings(false)} agents={agents} />
          )}
          {showHelpMcpTools && (
            <HelpDialog onClose={() => setShowHelpMcpTools(false)} />
          )}
          {showProjectPicker && (
            <ProjectPickerDialog
              isFullScreen={false}
              onProjectOpened={handleProjectOpened}
              onCancel={() => setShowProjectPicker(false)}
            />
          )}
          {editingAgentId && (() => {
            const agent = agents.find(a => a.id === editingAgentId)
            return agent ? <EditAgentDialog agent={agent} onClose={() => setEditingAgentId(null)} /> : null
          })()}
          {pendingProposal && (
            <TeamProposalDialog
              proposal={pendingProposal}
              grantCode={grantCodes[pendingProposal.id]}
              activeTabId={activeTabId}
              onClose={() => setPendingProposal(null)}
              onApproved={(spawned) => layoutTeamInGrid(spawned)}
            />
          )}
          <div className="cog-toasts">
            <UpdateNotice />
            {sleepNotice && (
              <div className="cog-toast cog-toast--danger" role="status">
                <div className="cog-toast__head">
                  <Icon name="circle-alert" size={15} />
                  <span className="cog-toast__text">{sleepNotice}</span>
                  <Button variant="icon" onClick={() => setSleepNotice(null)} aria-label="Dismiss" title="Dismiss"><Icon name="x" size={14} /></Button>
                </div>
              </div>
            )}
          </div>
          <WhatsNewDialog />
        </>
      )}
    </div>
  )
}
