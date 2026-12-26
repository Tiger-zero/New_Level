import { Extension, Node, mergeAttributes } from '@tiptap/core'
import { Highlight } from './highlight'
import { ContentsBlock } from './Contents'
import { codeView } from './diagram'
import { numberingPlugin } from './numbering'
import { typingLayoutPlugin } from './typingLayout'
import StarterKit from '@tiptap/starter-kit'
import Image from '@tiptap/extension-image'
import { Table, TableKit } from '@tiptap/extension-table'
import { columnResizing, tableEditingKey } from '@tiptap/pm/tables'
import { TaskList } from '@tiptap/extension-list'
import { Footnote } from './footnotes'
import './footnotes.css'
import { PlannedTask } from './PlannedTask'
import UniqueID from '@tiptap/extension-unique-id'
import { Plugin } from '@tiptap/pm/state'
import { Slice } from '@tiptap/pm/model'
import { duplicateFragment, foldPlugin, keepsParagraphId, keepsTables, uploadPositions } from './sections'

const uuid = '[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}'
const internalLink = new RegExp('^(?:/p/'+uuid+'(?:#b-'+uuid+')?|#b-'+uuid+'|/api/assets/'+uuid+')$')
export function validHref(href: string): boolean {
  // Keep internal route names case-sensitive and reject malformed escapes
  // before the editor inserts a link that the Go document validator rejects.
  if (!href || /[\s\p{Cc}\\]|%(?![a-f\d]{2})/iu.test(href)) return false
  if (internalLink.test(href)) return true
  if (!/^(https?:\/\/[^/?#]|mailto:[^/?#])/i.test(href)) return false
  try { new URL(href); return true } catch { return false }
}

const assetPath = new RegExp('^/api/assets/(' + uuid + ')$')
export function hostedImage(src: string | null): string | null {
  if (!src) return null
  try {
    const url = new URL(src, location.href)
    return url.origin === location.origin ? assetPath.exec(url.pathname)?.[1] ?? null : null
  } catch { return null }
}
export const ManuscriptImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      src: { default: null, parseHTML: el => '/api/assets/' + hostedImage(el.getAttribute('src')) },
      assetId: { default: null, parseHTML: el => hostedImage(el.getAttribute('src')), renderHTML: attrs => ({ 'data-asset-id': attrs.assetId }) },
    }
  },
  parseHTML() { return [{ tag: 'img[src]', getAttrs: el => hostedImage(el.getAttribute('src')) ? {} : false }] },
}).configure({ HTMLAttributes: { loading: 'lazy', decoding: 'async' } })

export const Attachment = Node.create({
  name: 'attachment', group: 'block', atom: true, selectable: true, draggable: true,
  addAttributes() {
    return {
      assetId: { default: null, parseHTML: el => el.getAttribute('data-asset-id'), renderHTML: attrs => ({ 'data-asset-id': attrs.assetId }) },
      name: { default: '附件', parseHTML: el => el.textContent, rendered: false },
    }
  },
  parseHTML() { return [{ tag: 'a[data-asset-id][data-attachment]' }] },
  renderHTML({ node, HTMLAttributes }) {
    return ['a', mergeAttributes(HTMLAttributes, { 'data-attachment': '', href: '/api/assets/' + encodeURIComponent(node.attrs.assetId), download: node.attrs.name, class: 'editor-file' }), node.attrs.name]
  },
})

const blockTypes = ['paragraph','heading','blockquote','codeBlock','bulletList','orderedList','listItem','taskList','taskItem','table','tableRow','tableCell','tableHeader','image','attachment','horizontalRule','tableOfContents','footnote']

// UniqueID maintains IDs across typing, splitting and merging. Clipboard copies
// additionally remap links inside the copied fragment. A cut from this view may
// retain IDs that no longer exist in the source document.
const ManuscriptID = UniqueID.extend({
  addProseMirrorPlugins() {
    const base = this.parent?.() ?? []
    let cut: Slice | null = null
    let draggingHere = false
    let move = false
    return base.map(plugin => new Plugin({
      ...plugin.spec,
      appendTransaction(transactions, before, after) {
        if (keepsParagraphId(transactions)) return
        return plugin.spec.appendTransaction?.call(this, transactions, before, after)
      },
      props: {
        ...plugin.spec.props,
        handleDOMEvents: {
          cut: view => { cut = view.state.selection.content(); return false },
          dragstart: () => { draggingHere = true; return false },
          dragend: () => { draggingHere = false; return false },
          drop: (_view, e) => {
            move = draggingHere && !e.altKey && !e.ctrlKey
            draggingHere = false
            return false
          },
        },
        transformPasted(slice, view) {
          if (move) { move = false; return slice }
          if (cut && cut.content.eq(slice.content)) {
            cut = null
            const existing = new Set<string>()
            view.state.doc.descendants(node => { if (node.attrs.id) existing.add(node.attrs.id) })
            let collision = false
            slice.content.descendants(node => { if (existing.has(node.attrs.id)) collision = true })
            if (!collision) return slice
          }
          cut = null
          return new Slice(duplicateFragment(slice.content), slice.openStart, slice.openEnd)
        },
      },
    }))
  },
}).configure({ types: blockTypes })

// A live editor starts read-only until first sync. Tiptap checks the initial
// editable state only once, but the resize plugin itself checks view.editable
// on each mouse event, so it is safe to attach it before the handshake.
const ManuscriptTable = Table.extend({
  addProseMirrorPlugins() {
    const plugins = (this.parent?.() || []).map(plugin => {
      const {appendTransaction} = plugin.spec
      if (plugin.spec.key !== tableEditingKey || !appendTransaction) return plugin
      return new Plugin({
        ...plugin.spec,
        appendTransaction(transactions, before, after) {
          if (keepsTables(transactions)) return
          return appendTransaction.call(this, transactions, before, after)
        },
      })
    })
    if (this.editor.isEditable) return plugins
    const {cellMinWidth, handleWidth, lastColumnResizable} = this.options
    return [columnResizing({handleWidth, cellMinWidth, defaultCellMinWidth: cellMinWidth,
      lastColumnResizable, View: null}), ...plugins]
  },
}).configure({resizable:true, cellMinWidth:72, handleWidth:5})

// This optional event producer replays every transaction in a timer. Neither
// manuscript subscribes to delete notifications. Editing commands and undo
// are handled by the keymap and history / collaboration extensions.
export const manuscriptCore = { delete: false } as const

export const manuscriptExtensions = [
  // A page directory belongs to the document, never inside a list, quote or table.
  Node.create({ name: 'doc', topNode: true, content: '(block | tableOfContents | footnote)+' }),
  ContentsBlock,
  Highlight,
  StarterKit.configure({ document: false, trailingNode: false, link: { openOnClick: false, isAllowedUri: validHref, HTMLAttributes: { rel: 'noopener noreferrer', target: null } } }),
  Footnote, ManuscriptImage, Attachment, ManuscriptTable, TableKit.configure({ table: false }),
  TaskList, PlannedTask, ManuscriptID,
  Extension.create({
    name: 'manuscriptChapterState',
    addProseMirrorPlugins() { return [foldPlugin(), numberingPlugin(), typingLayoutPlugin(), uploadPositions(), new Plugin({props:{nodeViews:{codeBlock:codeView}}})] },
  }),
]
