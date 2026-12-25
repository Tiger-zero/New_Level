import type {Page} from './data'

// Days are calendar days in the user's timezone. In particular, the day
// after a DST transition need not start exactly 24 hours later.
export function searchRange(period:string, start:string, end:string, today = new Date()) {
  if (!period) return ''
  const from = period === 'custom' ? new Date(start+'T00:00:00') : new Date(today)
  const until = period === 'custom' ? new Date(end+'T00:00:00') : new Date(today)
  from.setHours(0,0,0,0)
  until.setHours(0,0,0,0)
  if (period !== 'custom') from.setDate(from.getDate()+1-Number(period))
  until.setDate(until.getDate()+1)
  if (!(from < until)) return undefined
  return '&' + new URLSearchParams({from:from.toISOString(),until:until.toISOString()})
}

export function subtree(pages:Page[], root:string) {
  const children = new Map<string,string[]>()
  for (const page of pages) {
    if (!page.parentId || page.deletedAt) continue
    const ids = children.get(page.parentId) ?? []
    ids.push(page.id)
    children.set(page.parentId,ids)
  }
  if (!pages.some(page => page.id===root && !page.deletedAt)) return []
  const included = new Set([root])
  for (const id of included) for (const child of children.get(id) ?? []) included.add(child)
  return pages.filter(page => included.has(page.id))
}

export function reviewPool(pages:Page[], topic:string, current:string|undefined, recent:string[]) {
  const candidates = topic ? subtree(pages,topic) : pages
  return candidates.filter(p => !p.deletedAt && p.id!==current && p.id!==topic && !recent.includes(p.id))
}
