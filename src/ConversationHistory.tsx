import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { animate, AnimatePresence, motion } from 'motion/react'
import { ClockCounterClockwise, Check, Copy, DownloadSimple, Plus, Trash, FolderSimple, NotePencil } from '@phosphor-icons/react'
import { getRoundedRectPath, getSurfaceRadius } from './lib/continuous'

export interface HistoryEntry { id: string; title: string; updatedAt: number; projectId?: string; projectTitle?: string }
export interface HistoryProject { id: string; title: string; sharedInfoCount: number }

/** One surface changes size; content never scales with the surface. */
export function ConversationHistory({ entries, projects, activeProjectId, onNewProject, onManageProject, activeId, open, onOpenChange, reduced, onSelect, onNew, onCopy, onExport, onDelete, notice }: {
  entries: HistoryEntry[]
  projects?: HistoryProject[]
  activeProjectId?: string
  onNewProject?: () => void
  onManageProject?: () => void
  activeId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  reduced: boolean
  onSelect: (id: string) => void
  onNew: (projectId?: string) => void
  onCopy: (id: string) => void
  onExport: (id: string) => void
  onDelete: (id: string) => void
  notice: string
}) {
  const [contentVisible, setContentVisible] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  const [projectFilter, setProjectFilter] = useState<string | null | undefined>(null)
  const filteredEntries = projectFilter === null ? entries : entries.filter(entry => entry.projectId === projectFilter)
  const deleteTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const readViewport = () => ({ width: innerWidth, height: innerHeight, topPadding: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--window-top-padding')) || 0, composerHeight: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--composer-height')) || 50 })
  const [viewport, setViewport] = useState(readViewport)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const first = useRef<HTMLButtonElement>(null)
  const size = viewport.composerHeight
  const inset = viewport.width <= 640 ? 13 : 18
  const width = Math.min(344, Math.max(size, viewport.width - inset * 2))
  const top = inset + viewport.topPadding
  const height = Math.max(size, viewport.height - top - inset)
  const radius = getSurfaceRadius(size)
  const [surfaceSize, setSurfaceSize] = useState({ width: size, height: size, progress: 0 })
  const currentGeometry = useRef(surfaceSize)
  const cornerRadius = Math.min(radius, surfaceSize.width / 2, surfaceSize.height / 2)
  const surfacePath = getRoundedRectPath(surfaceSize.width, surfaceSize.height, cornerRadius)
  const surfaceInnerPath = getRoundedRectPath(surfaceSize.width - 2, surfaceSize.height - 2, Math.max(0, cornerRadius - 1))
  const close = () => { onOpenChange(false); cancelDelete(); trigger.current?.focus() }
  useEffect(() => {
    const timeout = setTimeout(() => setContentVisible(open), reduced ? 0 : open ? 180 : 420)
    return () => clearTimeout(timeout)
  }, [open, reduced])
  const cancelDelete = () => { if (deleteTimer.current) clearTimeout(deleteTimer.current); setPendingDelete(null) }
  const confirmDelete = (id: string) => {
    if (pendingDelete === id) { cancelDelete(); onDelete(id); return }
    cancelDelete()
    setPendingDelete(id)
    deleteTimer.current = setTimeout(() => setPendingDelete(null), 5000)
  }

  useEffect(() => {
    const resize = () => setViewport(readViewport())
    const observer = new MutationObserver(resize)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-window-mode'] })
    window.addEventListener('resize', resize)
    return () => { window.removeEventListener('resize', resize); observer.disconnect() }
  }, [])

  useEffect(() => () => { if (deleteTimer.current) clearTimeout(deleteTimer.current) }, [])

  useLayoutEffect(() => {
    const from = currentGeometry.current
    const to = { width: open ? width : size, height: open ? height : size, progress: open ? 1 : 0 }
    const commit = (progress: number) => {
      const t = Math.max(0, Math.min(1, progress))
      const next = { width: from.width + (to.width - from.width) * t, height: from.height + (to.height - from.height) * t, progress: from.progress + (to.progress - from.progress) * t }
      currentGeometry.current = next
      setSurfaceSize(next)
    }
    if (Object.keys(to).every(key => from[key as keyof typeof from] === to[key as keyof typeof to])) return
    if (reduced) { commit(1); return }
    const animation = animate(0, 1, { type: 'spring', stiffness: 330, damping: 38, mass: 1, onUpdate: commit })
    return () => animation.stop()
  }, [open, width, height, size, radius, reduced])

  useEffect(() => {
    if (!open) return
    const pointer = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) { onOpenChange(false); cancelDelete() }
    }
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (pendingDelete) cancelDelete(); else close() }
    }
    document.addEventListener('pointerdown', pointer)
    document.addEventListener('keydown', keyboard, true)
    return () => {
      document.removeEventListener('pointerdown', pointer)
      document.removeEventListener('keydown', keyboard, true)
    }
  }, [open, pendingDelete])

  return <div ref={root} className={`history-anchor ${open ? 'is-open' : ''}`} style={{ '--history-open-width': `${width}px`, '--history-open-height': `${height}px` } as CSSProperties}>
    <div className="history-surface" style={{ width: surfaceSize.width, height: surfaceSize.height, borderRadius: cornerRadius }}>
      <svg className="history-shape" aria-hidden="true" width={surfaceSize.width} height={surfaceSize.height} viewBox={`0 0 ${surfaceSize.width} ${surfaceSize.height}`} data-geometry="circular-arc" data-corner-radius={cornerRadius} data-open-progress={surfaceSize.progress}>
        {surfacePath && <path d={surfacePath} className="history-shape-fill" style={{ opacity: surfaceSize.progress }} />}
        {surfaceInnerPath && <path d={surfaceInnerPath} transform="translate(1 1)" className="history-shape-stroke" style={{ opacity: surfaceSize.progress }} />}
      </svg>
      <button ref={trigger} className="history-trigger" aria-label="历史会话" aria-expanded={open} aria-controls={open ? 'conversation-history' : undefined}
        onClick={() => { if (open) cancelDelete(); onOpenChange(!open) }}
        onKeyDown={event => {
          if (event.key === 'ArrowDown') { event.preventDefault(); onOpenChange(true); requestAnimationFrame(() => first.current?.focus()) }
        }}>
        <motion.span animate={{ rotate: open ? -30 : 0 }} transition={reduced ? { duration: 0 } : { type: 'spring', stiffness: 280, damping: 27 }}><ClockCounterClockwise size={22} weight="regular" /></motion.span>
      </button>
      <AnimatePresence>{contentVisible && <motion.div id="conversation-history" className="history-content" role="region" aria-label="历史会话列表"
        inert={!open} aria-hidden={!open} style={{ width, height, borderRadius: 0, pointerEvents: open ? 'auto' : 'none', clipPath: surfacePath ? `path('${surfacePath}')` : undefined }} initial={{ opacity: 0 }} animate={{ opacity: open ? 1 : 0 }} exit={{ opacity: 0 }}
        transition={{ duration: reduced ? 0 : 0.16, delay: reduced ? 0 : 0.06 }}>
        <span className="history-title">历史会话</span>
        <div className="history-list">
          {projects && <div className="history-projects" aria-label="项目分组">
            <div className="history-project-actions"><button className="history-project" onClick={() => { close(); onNewProject?.() }}><FolderSimple size={17} /><span>新项目</span></button><button className="history-project" onClick={() => { close(); onManageProject?.() }}><NotePencil size={17} /><span>管理项目</span></button></div>
            <button className={`history-project ${projectFilter === null ? 'active' : ''}`} aria-pressed={projectFilter === null} onClick={() => setProjectFilter(null)}><span>全部对话</span></button>
            {projects.map(project => <button key={project.id} className={`history-project ${project.id === projectFilter ? 'active' : ''}`} aria-pressed={project.id === projectFilter} onClick={() => setProjectFilter(project.id)}><FolderSimple size={15} /><span>{project.title || '未命名项目'}</span>{project.sharedInfoCount > 0 && <small>{project.sharedInfoCount}</small>}</button>)}
            <button className={`history-project ${projectFilter === undefined ? 'active' : ''}`} aria-pressed={projectFilter === undefined} onClick={() => setProjectFilter(undefined)}><span>未分组</span></button>
          </div>}
          <button ref={first} className="history-new" onClick={() => { close(); onNew(projectFilter === null ? activeProjectId : projectFilter) }}><Plus size={17} /><span>新对话</span></button>
          {filteredEntries.length === 0 ? <p className="history-empty">还没有历史对话</p> : <ul>{filteredEntries.map(entry => <li key={entry.id}>
            <div className="history-item">
              <button className="history-entry" aria-current={entry.id === activeId ? 'true' : undefined} onClick={() => { close(); onSelect(entry.id) }}>
                <span className="history-entry-copy"><span>{entry.title}</span><small>{entry.projectTitle ? `${entry.projectTitle} · ` : ''}{new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(entry.updatedAt)}</small></span>
                {entry.id === activeId && <Check size={15} />}
              </button>
              <div className="history-actions">
                <button className="history-action" aria-label={`复制会话：${entry.title}`} title="复制会话" onClick={() => { cancelDelete(); onCopy(entry.id) }}><Copy size={15} /></button>
                <button className="history-action" aria-label={`导出会话：${entry.title}`} title="导出 Markdown" onClick={() => { cancelDelete(); onExport(entry.id) }}><DownloadSimple size={15} /></button>
                <button className={`history-action history-delete ${pendingDelete === entry.id ? 'confirm' : ''}`} aria-label={`${pendingDelete === entry.id ? '确认删除' : '删除'}会话：${entry.title}`} title={pendingDelete === entry.id ? '再次点击确认删除' : '删除会话'} onClick={() => confirmDelete(entry.id)}>{pendingDelete === entry.id ? <Check size={15} /> : <Trash size={15} />}</button>
              </div>
              {pendingDelete === entry.id && <span className="history-delete-hint" role="status">再次点击确认删除 · Esc 取消</span>}
            </div>
          </li>)}</ul>}
        </div>
        {notice && <span className="history-notice" role="status">{notice}</span>}
      </motion.div>}</AnimatePresence>
    </div>
  </div>
}
