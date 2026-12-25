import type { Doc } from './data'
import type { JSONContent } from '@tiptap/core'

// Only document-level separators delimit slides. Do not mutate the live document.
export function slidesFor(doc: Doc, start?: string) {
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
      content.push(block)
      if (start && containsStart(block)) selected = true
    }
  }
  flush()
  if (!slides.length) slides.push({type:'doc',content:[{type:'paragraph'}]})
  return { slides, initial }
}
