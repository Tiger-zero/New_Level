import { TaskItem } from '@tiptap/extension-list'
import type { Node } from '@tiptap/pm/model'
import { createRoot } from 'react-dom/client'
import { fieldsOf, staleTask, statusOf, taskLabels } from './tasks'
import { TaskPlan } from './TaskPlan'

const validDate = (s:string|null) =>
  s && /^[0-9]{4}-\d{2}-\d{2}$/.test(s) && s.slice(0,4)!=='0000' &&
    !isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s) ? s : ''

export const PlannedTask = TaskItem.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      taskState:{
        default:'', keepOnSplit:false,
        parseHTML:el => fieldsOf({taskState:el.dataset.taskState}).taskState,
        renderHTML:a => ({'data-task-state':fieldsOf(a).taskState}),
      },
      taskDate:{
        default:'', keepOnSplit:false,
        parseHTML:el => validDate(el.dataset.taskDate || null),
        renderHTML:a => ({'data-task-date':a.taskDate}),
      },
    }
  },
  addNodeView() {
    const build = this.parent!()
    return props => {
      const base = build!(props)
      const {editor,getPos} = props
      const button = document.createElement('button')
      button.type = 'button'
      button.contentEditable = 'false'
      button.className = 'tf-task-pill'
      const summary = document.createElement('span')
      summary.contentEditable = 'false'
      summary.className = 'tf-task-read'
      base.dom.appendChild(button)
      base.dom.appendChild(summary)
      function update(n:Node) {
        const fields = fieldsOf(n.attrs)
        const label = taskLabels[statusOf(fields)] + (fields.taskDate ? ' · '+fields.taskDate : '')
        button.dataset.label = label
        button.setAttribute('aria-label','安排待办 · '+label)
        button.title = '设置状态和截止日期'
        summary.dataset.label = label
      }
      update(props.node)
      button.onmousedown = e => e.preventDefault()
      button.onclick = e => {
        e.stopPropagation()
        const pos = getPos()
        const original = pos!=null && editor.state.doc.nodeAt(pos)
        if (!editor.isEditable || !original || original.type.name!=='taskItem') return
        // Only mount a React tree for the open dialog, even in long checklists.
        const host = document.createElement('div')
        document.body.append(host)
        const root = createRoot(host)
        const close = () => {
          editor.off('destroy', close)
          host.remove()
          queueMicrotask(() => root.unmount())
        }
        editor.on('destroy',close)
        root.render(<TaskPlan source={fieldsOf(original.attrs)} label={original.firstChild?.textContent || ''}
          close={close} save={patch => {
            if (editor.isDestroyed || !editor.isEditable) throw new Error(staleTask)
            const at=getPos()
            if (at==null || !editor.state.doc.nodeAt(at)?.eq(original)) throw new Error(staleTask)
            const tr=editor.state.tr
            for (const [key,value] of Object.entries(patch)) tr.setNodeAttribute(at,key,value)
            if (tr.docChanged) editor.view.dispatch(tr)
          }}/>)
      }
      return {
        ...base,
        stopEvent:event => event.target===button,
        update(node,decos,inner) {
          if (!base.update?.(node,decos,inner)) return false
          update(node)
          return true
        },
      }
    }
  },
}).configure({nested:true})
