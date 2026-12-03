import { newId } from './id'

export type ProjectSharedInfo = { id: string; title: string; content: string; updatedAt: number }
export type Project = { id: string; title: string; createdAt: number; updatedAt: number; sharedInfo: ProjectSharedInfo[] }

export function createProject(title = '未命名项目'): Project {
  const now = Date.now()
  return { id: newId(), title: title.trim() || '未命名项目', createdAt: now, updatedAt: now, sharedInfo: [] }
}

export function normalizeProjects(value: unknown): Project[] {
  if (!Array.isArray(value)) return []
  return value.filter(item => item && typeof item.id === 'string').map(item => ({
    id: item.id,
    title: typeof item.title === 'string' && item.title.trim() ? item.title : '未命名项目',
    createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
    updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
    sharedInfo: Array.isArray(item.sharedInfo) ? item.sharedInfo.filter((info: any) => info && typeof info.id === 'string' && typeof info.content === 'string').map((info: any) => ({ id: info.id, title: typeof info.title === 'string' ? info.title : '共享信息', content: info.content, updatedAt: typeof info.updatedAt === 'number' ? info.updatedAt : Date.now() })) : [],
  }))
}

export function addSharedInfo(project: Project, title: string, content: string): Project {
  const now = Date.now()
  return { ...project, updatedAt: now, sharedInfo: [...project.sharedInfo, { id: newId(), title: title.trim() || '共享信息', content: content.trim(), updatedAt: now }] }
}

export function updateSharedInfo(project: Project, id: string, patch: Partial<Pick<ProjectSharedInfo, 'title' | 'content'>>): Project {
  const now = Date.now()
  return { ...project, updatedAt: now, sharedInfo: project.sharedInfo.map(info => info.id === id ? { ...info, ...patch, updatedAt: now } : info) }
}

export function removeSharedInfo(project: Project, id: string): Project {
  return { ...project, updatedAt: Date.now(), sharedInfo: project.sharedInfo.filter(info => info.id !== id) }
}
