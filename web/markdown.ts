import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { toMarkdown } from 'mdast-util-to-markdown'
import { uuid } from './uuid.js'
import { noteMarker } from './editor/footnotes'
import { validHref } from './editor/schema'

export type DocNode = {
  type: string
  text?: string
  attrs?: Record<string, any>
  marks?: { type: string, attrs?: Record<string, any> }[]
  content?: DocNode[]
}
type Md = { type: string, children?: Md[], [key: string]: any }
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export const isId = (v: unknown): v is string => typeof v === 'string' && uuidPattern.test(v)
const localAsset = /^\/api\/assets\/([a-f\d-]+)$/i
export function assetId(node: DocNode) {
  const id = node.attrs?.assetId || localAsset.exec(node.attrs?.src || '')?.[1]
  return isId(id) ? id : null
}
export function safeLink(value: unknown): string | null {
  if (typeof value !== 'string' || /[\x00-\x20\\]/.test(value) || !validHref(value)) return null
  // Internal targets consist only of fixed path components and UUIDs.
  return value.startsWith('/') || value.startsWith('#') ? value.toLowerCase() : value
}
const txt = (value: string): Md => ({type:'text', value})
const paragraph = (content: DocNode[] = []): DocNode => ({type:'paragraph', attrs:{id:uuid()}, ...(content.length ? {content} : {})})
export function textOf(n: DocNode): string {
  if (n.type === 'hardBreak') return '\n'
  if (n.type === 'tableOfContents') return '[toc]'
  return n.text ?? (n.content || []).map(textOf).join('')
}
export function readMarkdown(input: string) {
  const warnings = new Set<string>()
  const source = input.replace(/^\uFEFF/, '')
  const ast = fromMarkdown(source, {extensions:[gfm()], mdastExtensions:[gfmFromMarkdown()]}) as Md
  const defs = new Map<string, Md>()
  const noteIds=new Map<string,string>()
  function gatherDefs(n: Md) {
    if (n.type === 'definition' && !defs.has(n.identifier)) defs.set(n.identifier, n)
    if (n.type==='footnoteDefinition' && !noteIds.has(n.identifier)) noteIds.set(n.identifier,uuid())
    n.children?.forEach(gatherDefs)
  }
  gatherDefs(ast)
  function reference(n: Md): Md {
    if (n.type !== 'linkReference' && n.type !== 'imageReference') return n
    const def = defs.get(n.identifier)
    return {...n, type:n.type === 'imageReference' ? 'image' : 'link', url:def?.url, title:def?.title}
  }
  function inline(input: Md, marks: DocNode['marks'] = []): DocNode[] {
    const n = reference(input)
    const text = (s: string): DocNode[] => s ? [{type:'text', text:s, ...(marks.length ? {marks} : {})}] : []
    if (n.type === 'text') return text(n.value)
    if (n.type==='footnoteReference') {
      const target=noteIds.get(n.identifier)
      if (!target) return text('[^'+n.identifier+']')
      return [{type:'text',text:noteMarker,marks:[{type:'link',attrs:{href:'#b-'+target}}]}]
    }
    if (n.type === 'inlineCode') {
      if (marks.length) warnings.add('行内代码已保留，代码上的其他格式或链接已移除。')
      return [{type:'text', text:n.value, marks:[{type:'code'}]}]
    }
    // Footnotes flatten nested blocks to inline content. Code stores its
    // literal source in value, not children. Keep blank lines as real breaks.
    if (n.type === 'code') {
      const result: DocNode[] = []
      for (const [index, line] of n.value.split(/\r\n?|\n/).entries()) {
        if (index) result.push({type:'hardBreak'})
        if (line) result.push({type:'text', text:line})
      }
      return result
    }
    if (n.type === 'break') return [{type:'hardBreak'}]
    if (n.type === 'html') { warnings.add('原始 HTML 标签已忽略。'); return [] }
    if (n.type === 'image' || n.type === 'link') {
      // Inline images turn into text. A badge must retain the surrounding
      // link, since a single text run cannot carry two link marks.
      let next = marks
      if (!marks.some(m => m.type === 'link')) {
        const href = safeLink(n.url)
        if (href) next = [...marks, {type:'link',attrs:{href}}]
        else if (n.type === 'link') warnings.add('相对或不支持的链接保留了标签文字，未导入目标。')
      }
      if (n.type === 'link') return (n.children || []).flatMap(child => inline(child, next))
      warnings.add('非本库图片或嵌套行内图片已转为文字或链接。导入本应用的图文 ZIP 可保留附件。')
      return inline(txt(n.alt || n.url || '图片'), next)
    }
    const markType = ({emphasis:'italic',strong:'bold',delete:'strike'} as Record<string,string>)[n.type]
    let next = marks
    if (markType && !marks.some(mark => mark.type === markType)) next = [...marks, {type:markType}]
    return (n.children || []).flatMap(child => inline(child, next))
  }
  function block(type: string, content: DocNode[], attrs = {}): DocNode {
    return {type, attrs:{...attrs,id:uuid()}, ...(content.length ? {content} : {})}
  }
  const importedNotes:DocNode[]=[]
  const usedIds=new Set<string>()
  function blocks(n: Md): DocNode[] {
    const c = n.children || []
    switch (n.type) {
      case 'paragraph': {
        const result: DocNode[] = []
        let inlines: DocNode[] = []
        for (const child of c) {
          const v = reference(child)
          const id = localAsset.exec(v.url || '')?.[1]
          if (v.type === 'image' && isId(id)) {
            if (inlines.length) result.push(paragraph(inlines))
            inlines = []
            result.push(block('image', [], {assetId:id,src:v.url,alt:v.alt || '',title:v.title || null}))
          } else if (v.type === 'link' && c.length === 1 && isId(id)) {
            result.push(block('attachment', [], {assetId:id, name:inline(v).map(textOf).join('') || '附件'}))
          } else inlines.push(...inline(v))
        }
        if (inlines.length || !result.length) result.push(paragraph(inlines))
        return result
      }
      case 'heading': return [block('heading',c.flatMap(v=>inline(v)),{level:n.depth})]
      case 'code': return [block('codeBlock',n.value ? [{type:'text',text:n.value}] : [],{language:n.lang || null})]
      case 'blockquote': {
        const children = c.flatMap(blocks)
        return [block('blockquote',children.length ? children : [paragraph()])]
      }
      case 'list': {
        // Mixed checklists are split into consecutive lists so plain items stay plain.
        const result: DocNode[] = []
        c.forEach((item,index) => {
          const task = typeof item.checked === 'boolean'
          const type = task ? 'taskList' : n.ordered ? 'orderedList' : 'bulletList'
          let list = result.at(-1)
          if (list?.type !== type) { list = block(type,[],n.ordered && !task ? {start:(n.start ?? 1)+index} : {}); list.content=[]; result.push(list) }
          const children = (item.children || []).flatMap(blocks)
          if (children[0]?.type !== 'paragraph') children.unshift(paragraph())
          list.content!.push(block(task ? 'taskItem' : 'listItem',children,task ? {checked:item.checked} : {}))
        })
        return result
      }
      case 'table': {
        const width = Math.max(...c.map(row=>(row.children || []).length))
        return [block('table',c.map((row,i)=>block('tableRow', Array.from({length:width},(_,j)=>block(i===0 ? 'tableHeader' : 'tableCell',[paragraph((row.children?.[j]?.children || []).flatMap(v=>inline(v)))])))))]
      }
      case 'thematicBreak': return [block('horizontalRule',[])]
      case 'footnoteDefinition': {
        const id=noteIds.get(n.identifier)
        if (!id) return []
        const lines:DocNode[]=[]
        for (const part of c) {
          if (lines.length) lines.push({type:'hardBreak'})
          if (part.type==='paragraph') lines.push(...(part.children||[]).flatMap(v=>inline(v)))
          else {
            warnings.add('脚注中的复杂块已保留为文字。')
            for (const node of inline(part)) lines.push(node)
          }
        }
        const note:DocNode={type:'footnote',attrs:{id},content:lines}
        if (usedIds.has(id)) {
          warnings.add('相同编号的多条脚注仅引用第一条，其他说明保留为未引用。')
          note.attrs={id:uuid()}
        }
        usedIds.add(id)
        importedNotes.push(note)
        return []
      }
      case 'definition': return []
      case 'html': warnings.add('原始 HTML 标签已忽略。'); return []
      default: warnings.add('以下 Markdown 扩展已降级或省略：'+n.type); return c.flatMap(blocks)
    }
  }
  const content: DocNode[] = []
  const anchors = new Map<string,string>()
  let previousAnchor: string | undefined
  for (const item of ast.children || []) {
    const rawHtml = item.type === 'html' ? item.value :
      item.type === 'paragraph' && item.children?.every(v=>v.type === 'html') ? item.children.map(v=>v.value).join('') : ''
    const match = /^<a id="b-([a-f\d-]+)"><\/a>$/i.exec(rawHtml.trim())
    if (match && isId(match[1])) {
      previousAnchor = match[1].toLowerCase()
      continue
    }
    // Check the source as well as the parsed token. An escaped \[toc] or
    // character reference also decodes to the text "[toc]" but stays literal.
    const token = item.type === 'paragraph' && item.children?.length === 1 ? item.children[0] : null
    const toc = token?.type === 'text' && /^\[toc\]$/i.test(source.slice(token.position.start.offset, token.position.end.offset))
    const nodes = toc ? [block('tableOfContents', [])] : blocks(item)
    if (previousAnchor && nodes[0]?.attrs?.id) anchors.set(previousAnchor,nodes[0].attrs.id)
    previousAnchor = undefined
    content.push(...nodes)
  }
  for (const id of noteIds.values()) anchors.set(id,id)
  content.push(...importedNotes)
  function remap(n: DocNode) {
    // Sibling text runs can share a mark. Remap each from the original href.
    if (n.marks) n.marks = n.marks.map(m => {
      const href = m.attrs?.href
      if (m.type === 'link' && typeof href === 'string' && href.startsWith('#b-')) {
        const mapped = anchors.get(href.slice(3))
        if (mapped) return {type:'link',attrs:{href:'#b-'+mapped}}
        warnings.add('文中有未找到目标的块定位链接。')
      }
      return m
    })
    n.content?.forEach(remap)
  }
  content.forEach(remap)
  return {doc: {type:'doc',content:content.length ? content : [paragraph()]} as DocNode, warnings:[...warnings]}
}
export type Resolver = (n: DocNode) => string
export type Links = (href: string) => string | null
export const appAsset: Resolver = n => assetId(n) ? '/api/assets/'+assetId(n) : ''
// Static exports use the same first-occurrence order as the live editor.
// Keep the occurrence index so a reused definition links back to every source.
export function exportNotes(doc:DocNode) {
  type Definition={number:number,total:number,id:string}
  const definitions=new Map<string,Definition>()
  const refs=new Map<DocNode,{note:Definition,first:number,parts:string[]}>()
  for (const n of doc.content||[]) {
    const id=n.attrs?.id
    if (n.type==='footnote' && isId(id)) definitions.set(id,{number:0,total:0,id})
  }
  let count=0
  function visit(n:DocNode) {
    if (n.type==='footnote') return
    if (n.type==='text' && n.text?.includes(noteMarker)) {
      const href=n.marks?.find(m=>m.type==='link')?.attrs?.href
      const note=typeof href==='string' && href.startsWith('#b-') && definitions.get(href.slice(3))
      if (note) {
        if (!note.number) note.number=++count
        const parts=n.text.split(noteMarker)
        refs.set(n,{note,first:note.total+1,parts})
        note.total+=parts.length-1
      }
    }
    n.content?.forEach(visit)
  }
  if (definitions.size) visit(doc)
  return {definitions,refs}
}

export function writeMarkdown(doc: DocNode, resolve: Resolver = appAsset, link: Links = safeLink, anchors = false) {
  const warnings = new Set<string>()
  const notes=exportNotes(doc)
  function inline(n: DocNode): Md[] {
    const ref=notes.refs.get(n)
    if (ref) return ref.parts.flatMap((text,i)=>[
      ...(i ? [{type:'footnoteReference',identifier:String(ref.note.number)}] : []),
      ...(text ? inline({...n,text,marks:n.marks?.filter(m=>m.type!=='link')}) : []),
    ])
    if (n.type === 'hardBreak') return [{type:'break'}]
    if (n.type !== 'text') return []
    let result: Md = txt(n.text || '')
    if (n.marks?.some(m=>m.type==='code')) result = {type:'inlineCode',value:n.text || ''}
    for (const m of n.marks || []) {
      if (m.type === 'code') continue
      const type = ({bold:'strong',italic:'emphasis',strike:'delete'} as Record<string,string>)[m.type]
      if (type) result = {type,children:[result]}
      else if (m.type === 'link') {
        const url = link(String(m.attrs?.href || ''))
        if (url) result = {type:'link',url,children:[result]}
      } else warnings.add('Markdown 未保留格式：'+m.type)
    }
    return [result]
  }
  function asListItem(n: DocNode): Md {
    const children=(n.content || []).map(one)
    if(n.type==='taskItem'){
      const state=n.attrs?.checked?'':n.attrs?.taskState==='doing'?'进行中':n.attrs?.taskState==='cancelled'?'已取消':''
      const label=[state,n.attrs?.taskDate].filter(Boolean).join(' · ')
      if(label&&children[0]?.type==='paragraph')children[0].children?.unshift(txt('【'+label+'】 '))
    }
    return {type:'listItem',checked:n.type==='taskItem' ? !!n.attrs?.checked : null, children}
  }
  function one(n: DocNode): Md {
    const c = n.content || []
    switch(n.type) {
      // Emit a raw marker. Normal paragraph text is escaped by the serializer.
      case 'tableOfContents': return {type:'html',value:'[toc]'}
      case 'footnote': {
        const note=notes.definitions.get(n.attrs?.id)
        const children=c.flatMap(inline)
        if (!note?.total) {
          warnings.add('未引用的脚注已按普通段落保留。')
          return {type:'paragraph', children:[txt('【未引用脚注】'),...children]}
        }
        return {type:'footnoteDefinition',identifier:String(note.number),children:[{type:'paragraph',children}]}
      }
      case 'heading': return {type:'heading',depth:n.attrs?.level || 1,children:c.flatMap(inline)}
      case 'codeBlock': return {type:'code',lang:n.attrs?.language || null,value:textOf(n)}
      case 'blockquote': return {type:'blockquote',children:c.map(one)}
      case 'bulletList': case 'orderedList': case 'taskList': return {type:'list',ordered:n.type==='orderedList',start:n.attrs?.start || 1,children:c.map(asListItem)}
      case 'image': case 'attachment': {
        const url = resolve(n)
        if (!url) warnings.add('缺失附件路径。')
        const name = n.attrs?.alt || n.attrs?.name || (n.type==='image'?'图片':'附件')
        const children = url ? [n.type==='image' ? {type:'image',url,alt:name,title:n.attrs?.title || null} : {type:'link',url,children:[txt(name)]}] : [txt(name)]
        return {type:'paragraph',children}
      }
      case 'table': {
        const occupied: number[] = []
        if (c.some((row,index)=>(row.content || []).some(cell=>cell.type !== (index ? 'tableCell' : 'tableHeader'))))
          warnings.add('GFM 表格将首行作为表头，其他行作为正文。')
        return {type:'table',children:c.map((row,r) => {
          const cells: Md[] = []
          const blank = () => cells.push({type:'tableCell',children:[]})
          for (const cell of row.content || []) {
            while (occupied[cells.length] > r) blank()
            const cols = Math.max(1,Number(cell.attrs?.colspan) || 1)
            const rows = Math.max(1,Number(cell.attrs?.rowspan) || 1)
            if (!Number.isInteger(cols) || (cells.length+cols)*c.length > 100000)
              throw new Error('表格过大，无法导出 Markdown。')
            if (cols > 1 || rows > 1) warnings.add('Markdown 已展平合并单元格，文字保留在左上角。')
            if (cell.attrs?.colwidth) warnings.add('Markdown 不保留表格列宽。')
            const simple = cell.content?.length === 1 && cell.content[0].type === 'paragraph'
            if (!simple) warnings.add('复杂表格单元格在 Markdown 中已展平。')
            for (let i=0; i<cols; i++) occupied[cells.length+i] = r + rows
            cells.push({type:'tableCell',children:simple ? (cell.content![0].content || []).flatMap(inline) : [txt((cell.content||[]).map(textOf).join(' '))]})
            for (let i=1;i<cols;i++) blank()
          }
          while (cells.length < occupied.length) blank()
          return {type:'tableRow',children:cells}
        })}
      }
      case 'horizontalRule': return {type:'thematicBreak'}
      default:
        if (n.type!=='paragraph') warnings.add('Markdown 未保留块类型：'+n.type)
        return {type:'paragraph',children:n.type==='paragraph' ? c.flatMap(inline) : [txt(textOf(n))]}
    }
  }
  const children: Md[] = []
  for (const n of doc.content || []) {
    if (anchors && n.type!=='footnote' && isId(n.attrs?.id)) children.push({type:'html',value:'<a id="b-'+n.attrs.id+'"></a>'})
    children.push(one(n))
  }
  return {markdown:toMarkdown({type:'root',children} as any,{extensions:[gfmToMarkdown()],bullet:'-', fences:true}),warnings:[...warnings]}
}
