import { object } from './protocol.ts'

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    const fields = object(value)
    return '{' + Object.keys(fields).filter(key => fields[key] !== undefined).sort().map(key => JSON.stringify(key) + ':' + canonical(fields[key])).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

export function sameValue(a: unknown, b: unknown): boolean { return canonical(a) === canonical(b) }

function indexed(value: unknown): Map<string, unknown> {
  return new Map((Array.isArray(value) ? value : []).flatMap(item => {
    const id = object(item).id
    return typeof id === 'string' && id ? [[id, item] as const] : []
  }))
}

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Apply the writer's actual field changes, retaining independent edits already on disk.
function mergeObject(base: unknown, desired: unknown, current: unknown): unknown {
  if (sameValue(base, desired)) return current
  if ([base, desired, current].every(value => Array.isArray(value) && value.every(item => typeof object(item).id === 'string'))) return mergeList(base, desired, current)
  if (!plain(base) || !plain(desired) || !plain(current)) return desired
  const merged = { ...current }
  for (const key of new Set([...Object.keys(base), ...Object.keys(desired)])) {
    if (sameValue(base[key], desired[key])) continue
    if (!Object.hasOwn(desired, key)) delete merged[key]
    else Object.defineProperty(merged, key, { value: mergeObject(base[key], desired[key], current[key]), enumerable: true, writable: true, configurable: true })
  }
  return merged
}

function protectSettings(value: unknown, writerValue: unknown, diskValue: unknown): Record<string, unknown> {
  const settings = { ...object(value) }
  const writer = object(writerValue)
  const disk = object(diskValue)
  if (settings.provider === writer.provider && settings.baseUrl === writer.baseUrl) return settings
  const sameDiskEndpoint = settings.provider === disk.provider && settings.baseUrl === disk.baseUrl
  settings.apiKey = sameDiskEndpoint ? disk.apiKey ?? '' : ''
  if (sameDiskEndpoint && disk.models !== undefined) settings.models = disk.models
  else delete settings.models
  return settings
}

function mergeList(base: unknown, desired: unknown, current: unknown, profiles = false): unknown[] {
  const before = indexed(base)
  const next = indexed(desired)
  const merged = indexed(current)
  for (const id of new Set([...before.keys(), ...next.keys()])) {
    if (sameValue(before.get(id), next.get(id))) continue
    if (!next.has(id)) { merged.delete(id); continue }
    // An old window must never resurrect a record deleted since its last read.
    if (before.has(id) && !merged.has(id)) continue
    let value = mergeObject(before.get(id), next.get(id), merged.get(id))
    if (profiles) value = { ...object(value), settings: protectSettings(object(value).settings, object(next.get(id)).settings, object(merged.get(id)).settings) }
    merged.set(id, value)
  }
  const common = [...before.keys()].filter(id => next.has(id))
  const reordered = [...next.keys()].filter(id => before.has(id))
  if (!sameValue(common, reordered)) return [...next.keys(), ...[...merged.keys()].filter(id => !next.has(id))].filter(id => merged.has(id)).map(id => merged.get(id))
  return [...merged.values()]
}

export function mergeStateValue(key: string, base: unknown, desired: unknown, current: unknown): unknown {
  if (sameValue(base, desired)) return current
  if (key === 'soma-conversations' || key === 'soma-projects') {
    if (desired !== null && desired !== undefined && !Array.isArray(desired)) return desired
    return mergeList(base, desired, current).sort((a, b) => Number(object(b).updatedAt ?? 0) - Number(object(a).updatedAt ?? 0))
  }
  if (key === 'soma-service-profiles' && Array.isArray(object(desired).profiles)) {
    const prior = object(base)
    const next = object(desired)
    const disk = object(current)
    const profiles = mergeList(prior.profiles, next.profiles, disk.profiles, true)
    const selected = sameValue(prior.activeId, next.activeId) ? disk.activeId ?? next.activeId : next.activeId
    const activeId = profiles.some(profile => object(profile).id === selected) ? selected : object(profiles[0]).id ?? ''
    return { version: 1, activeId, profiles }
  }
  if (key === 'soma-service-settings' && plain(desired)) return protectSettings(mergeObject(base, desired, current), desired, current)
  return mergeObject(base, desired, current)
}
