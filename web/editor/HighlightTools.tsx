import { useState } from 'react'
import type { Editor } from '@tiptap/react'
import { TextSelection } from '@tiptap/pm/state'
import { colors, validColor, type Color } from './highlight'
import { Icon } from './icons'
import { commitBlock } from './blockActions'

export function HighlightTools({editor,user}:{editor:Editor,user:string}) {
  const storage='thinkflow/'+user+'/highlight'
  const [last,setLast]=useState<Color>(()=>{
    try { return validColor(localStorage.getItem(storage)) } catch { return 'yellow' }
  })
  const [open,setOpen]=useState(false)
  const {doc,selection,schema}=editor.state
  const active=doc.rangeHasMark(selection.from,selection.to,schema.marks.highlight)
  const disabled=!(selection instanceof TextSelection) || selection.empty || selection.$from.parent.type.spec.code
  function apply(color?:Color) {
    setOpen(false)
    if (!editor.isEditable || editor.state.doc!==doc || !editor.state.selection.eq(selection)) return
    const {from,to}=selection
    const mark=schema.marks.highlight
    const tr=editor.state.tr.removeMark(from,to,mark)
    if (color) {
      tr.addMark(from,to,mark.create({color}))
      setLast(color)
      try { localStorage.setItem(storage,color) } catch { /* Session only. */ }
    }
    if (tr.docChanged) commitBlock(editor.view,tr)
    editor.view.focus()
  }
  return <div className="editor-ink" onMouseDown={e=>e.preventDefault()}>
    <button type="button" className="editor-tool" aria-label="选区高亮" disabled={disabled}
      title={'高亮 · '+colors[last]} onClick={()=>apply(last)}>
      <b data-ink={last}>A</b>
    </button>
    <button type="button" className="editor-tool" aria-label="选择高亮颜色" aria-expanded={open}
      title="选择高亮颜色" disabled={disabled} onClick={()=>setOpen(!open)}><Icon name="chevron"/></button>
    {active && <button type="button" className="editor-tool" aria-label="清除高亮" title="清除高亮" onClick={()=>apply()}><Icon name="close"/></button>}
    {open && <div role="group" aria-label="高亮颜色" className="editor-palette-ink">
      {(Object.keys(colors) as Color[]).map(color=>
        <button className="editor-tool" key={color} aria-label={'高亮 · '+colors[color]} type="button"
          aria-pressed={color===last} title={colors[color]} onClick={()=>apply(color)}><b data-ink={color}/></button>)}
    </div>}
  </div>
}
