import { useState } from 'react'
import { ArrowLeft, Plus, Trash } from '@phosphor-icons/react'
import { ModelSelect } from './ModelSelect'
import type { Project, ProjectSharedInfo } from './lib/projects'

export function ProjectSettings({ projects, activeId, onSelect, onCreate, onRename, onAdd, onUpdate, onRemove, onBack }: {
  projects: Project[]
  activeId?: string
  onSelect(id: string | undefined): void
  onCreate(): void
  onRename(id: string, title: string): void
  onAdd(title: string, content: string): void
  onUpdate(id: string, patch: Partial<Pick<ProjectSharedInfo, 'title' | 'content'>>): void
  onRemove(id: string): void
  onBack(): void
}) {
  const active = projects.find(project => project.id === activeId)
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  return <main className="onboarding-view project-settings-view">
    <header className="onboarding-back"><button className="back-button" onClick={onBack}><ArrowLeft size={17} />返回对话</button></header>
    <div className="onboarding-scroll"><div className="onboarding-content">
      <h1>项目与共享信息</h1>
      <p className="onboarding-intro">把相关对话放进同一个项目。项目内的共享信息会随下一条消息提供给模型。</p>
      <div className="onboarding-field"><span>当前对话所属项目</span><ModelSelect label="当前对话所属项目" value={active?.id || ''} onChange={id => onSelect(id || undefined)} options={[{ value: '', label: '未分组' }, ...projects.map(project => ({ value: project.id, label: project.title || '未命名项目' }))]} /></div>
      <button className="onboarding-fetch" onClick={onCreate}><Plus size={16} />新项目</button>
      {active && <section key={active.id} className="project-shared-settings" aria-label="项目共享信息">
        <label className="onboarding-field"><span>项目名称</span><input aria-label="项目名称" value={active.title} maxLength={100} onChange={event => onRename(active.id, event.target.value)} /></label>
        <h2>共享信息</h2>
        {!active.sharedInfo.length && <p className="onboarding-intro">还没有共享信息。可以添加背景、写作要求或项目说明。</p>}
        {active.sharedInfo.map(info => <div key={info.id} className="project-shared-item">
          <label className="onboarding-field"><span>信息标题</span><input aria-label={`信息标题：${info.id}`} value={info.title} maxLength={100} onChange={event => onUpdate(info.id, { title: event.target.value })} /></label>
          <label className="onboarding-field"><span>信息内容</span><textarea aria-label={`信息内容：${info.id}`} rows={4} value={info.content} onChange={event => onUpdate(info.id, { content: event.target.value })} /></label>
          <button className="message-action" onClick={() => onRemove(info.id)} aria-label={`删除共享信息：${info.title}`}><Trash size={15} />删除这条信息</button>
        </div>)}
        <form onSubmit={event => { event.preventDefault(); if (!content.trim()) return; onAdd(title, content); setTitle(''); setContent('') }}>
          <label className="onboarding-field"><span>新信息标题</span><input aria-label="新信息标题" value={title} maxLength={100} onChange={event => setTitle(event.target.value)} placeholder="例如：项目说明" /></label>
          <label className="onboarding-field"><span>新信息内容</span><textarea aria-label="新信息内容" rows={4} value={content} onChange={event => setContent(event.target.value)} /></label>
          <button className="onboarding-fetch" type="submit" disabled={!content.trim()}>添加共享信息</button>
        </form>
      </section>}
    </div></div>
  </main>
}
