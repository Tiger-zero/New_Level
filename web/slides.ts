import type { Doc } from './data'
import type { JSONContent } from '@tiptap/core'

export type SlideMode = 'manual' | 'auto' | 'continuous'

// Only top-level blocks divide the snapshot. Keep all separators in continuous mode.
export function slidesFor(doc: Doc, start?: string, mode:SlideMode='manual') {
  if (mode==='continuous') return {slides:[doc],initial:0}
  // H1/H2 give a useful chapter break. In an outline starting at H3 or deeper,
  // use the highest rank actually present instead.
  const headingLevel = (node:JSONContent) => node.type==='heading' && node.content?.length ? Number(node.attrs?.level) : 7
  const depth = mode==='auto' ? Math.max(2,doc.content.reduce((min,n)=>Math.min(min,headingLevel(n)),6)) : 0
  function containsStart(n:JSONContent):boolean {
    return n.attrs?.id === start || !!n.content?.some(containsStart)
  }
  const slides: Doc[] = []
  let content: Doc['content'] = [], initial = 0, selected = false
  function flush() {
    if (content.some(n => n.type !== 'paragraph' || n.content?.length)) {
      if (selected) initial = slides.length
      slides.push({ type: 'doc', content })
    }
    content = []
    selected = false
  }
  for (const block of doc.content) {
    if (block.type === 'horizontalRule') flush()
    else {
      if (depth && headingLevel(block)<=depth) flush()
      content.push(block)
      if (start && containsStart(block)) selected = true
    }
  }
  flush()
  if (!slides.length) slides.push({type:'doc',content:[{type:'paragraph'}]})
  return { slides, initial }
}
