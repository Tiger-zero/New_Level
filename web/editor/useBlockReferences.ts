import {useEffect, useState} from 'react'
import {api} from '../data'
import {searchDelay} from '../searchResults'
import type {MenuQuery} from './commands'

type Hit = {pageId: string, blockId: string, title: string, text: string}
const noHits: Hit[] = []
type Result = {query: string, hits: Hit[], error?: string}

// Only the owner editor mounts this hook. Never issue an empty search or use
// results for an earlier selection after typing, dismissing or changing pages.
export function useBlockReferences(menu: MenuQuery | null, page: string) {
  const embedding = menu?.kind === 'embed'
  const query = embedding || menu?.kind === 'blockReference' ? menu.query.trim() : ''
  const [result, setResult] = useState<Result>()
  useEffect(() => {
    setResult(undefined)
    if (!query) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const hits = await api<Hit[]>('search?kind=blocks&q=' + encodeURIComponent(query), 'GET', undefined, controller.signal)
        if (!controller.signal.aborted) setResult({query, hits})
      } catch {
        if (!controller.signal.aborted) setResult({query, hits: [], error: '段落搜索需要联网，请稍后重试。'})
      }
    }, searchDelay(query))
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [query, page])
  const response = result?.query === query ? result : undefined
  const hint = !query ? (embedding ? '输入其他页面的原文关键词' : '输入要引用的正文片段') : !response ? '正在搜索…' :
    response.error ?? '没有匹配的段落'
  const hits = response?.hits ?? noHits
  return {hint, hits: embedding ? hits.filter(h=>h.pageId!==page && h.text.trim()!=='嵌入原文') : hits}
}
