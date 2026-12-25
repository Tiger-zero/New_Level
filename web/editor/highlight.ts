import { Mark } from '@tiptap/core'
import './highlight.css'

export const colors={yellow:'黄色',green:'绿色',blue:'蓝色',pink:'粉色',purple:'紫色'}
export type Color=keyof typeof colors
export function validColor(value:unknown):Color {
  return typeof value==='string' && Object.hasOwn(colors,value) ? value as Color : 'yellow'
}

export const Highlight=Mark.create({
  name:'highlight',
  inclusive:false,
  addAttributes() {
    return {color:{
      default:'yellow',
      parseHTML:el=>validColor(el.dataset.ink),
      renderHTML:attrs=>({'data-ink':validColor(attrs.color)}),
    }}
  },
  parseHTML:()=>[{tag:'mark[data-ink]'}],
  renderHTML:({HTMLAttributes})=>['mark',HTMLAttributes,0],
})
