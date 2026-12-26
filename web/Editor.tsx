import { Fragment as OptionGroup, createContext, memo, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { EditorContent, useEditor, useEditorState, type Editor as TiptapEditor } from '@tiptap/react'
import { Fragment, type Node as PMNode } from '@tiptap/pm/model'
import { uuid, type Doc, type Page, type RoomState } from './data'
import { feature } from './feature'
import { liveExtensions, LiveBar, useLive, type LiveSession } from './live'
import { excerptPlugin, embedLink } from './editor/embeds'
import { useBlockReferences } from './editor/useBlockReferences'
import { inlineCommand, localStamp, menuOptions, tableSize, typedCommand, type MenuQuery } from './editor/commands'
import { BlockPicker, type PickBlock } from './editor/BlockPicker'
import { SaveList } from './editor/PersonalLists'
import { FootnoteDialog, type NoteRange } from './editor/FootnoteDialog'
import { HighlightTools } from './editor/HighlightTools'
import { useBlockRange } from './editor/useBlockRange'
import { listFolding, revealList } from './editor/foldLists'
import { PageActions, type CreateChild, type PageAction } from './editor/PageActions'
import { canConvert, commitBlock, convertBlock, splitDistinctCells } from './editor/blockActions'
import { PageDetails, useEditProtection } from './editor/PageDetails'
import { Icon as WorkspaceIcon } from './icons'
import { blockEdit, type BlockEdit } from './editor/changes'
import { closeHistory } from '@tiptap/pm/history'
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import type { EditorProps, EditorView } from '@tiptap/pm/view'
import { manuscriptCore, manuscriptExtensions, validHref } from './editor/schema'
import { applyFold, blockOffset, chapters, duplicateFragment, editedTextPath, headingAtLine, moveRange, moveSection, pendingKey, type Chapter } from './editor/sections'
import { isRemotePlainParagraph } from './editor/remoteParagraph.js'
import { storedFiles, storeFile, type PendingFile } from './editor/files'
import { pasteMedia, samePicture, type PasteFile } from './editor/clipboard'
import { manuscriptScroll } from './editor/scroll'
import { ContentsNavigation, insertContents } from './editor/Contents'
import Outline, { useHeadingNumbers } from './editor/Outline'
import RecentImages from './editor/RecentImages'
import Previews from './editor/Previews'
import Backlinks from './Backlinks'
import { Icon } from './editor/icons'
import './editor/editor.css'

const TextPoster = feature('文字海报', () => import('./TextPoster'))

function posterText(node:PMNode, from=0, to=node.content.size) {
  return node.textBetween(from,to,'\n',leaf=>leaf.type.name==='hardBreak'?'\n':'').trim()
}

interface Props {
  title: string, onHelp: () => void,
  createChild?: CreateChild, openTool?: (tool: 'search'|'graph'|'mindmap'|'present') => void,
  userId: string, pageId: string, pages: Page[], subpages: {id:string, title:string}[], onOpenPage: (id:string, block?:string) => void,
  onReference: (id:string, block?:string) => void, onGraph: () => void,
  desktopOutline: boolean, outlineDrawerOpen: boolean, onCloseOutline: () => void,
  initialOutline?: {id:string, level:number, text:string}[],
  content: any, readOnly?: boolean, jump?: {id: string, seq: number},
  activeEditor: React.RefObject<TiptapEditor | null>
  onRoom?: (room: RoomState) => void
  onChange: (patch: BlockEdit, before: PMNode, after: PMNode) => void
  onUpload: (file: File) => Promise<{id: string, name: string, mime: string}>
}
interface Point { x: number, y: number }
interface Menu extends Point, MenuQuery { selected: number, anchor?: string }
interface BlockHit { top: HTMLElement, doc: PMNode, pos: number, node: PMNode }
interface Gutter { id: string, top: number, chapter: boolean }
const pageKey = () => location.pathname
function readFolds(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem('thinkflow-folds:'+pageKey()) || '[]')) } catch { return new Set() }
}
function place(x: number,y: number,height: number,width: number): CSSProperties {
  return {left: Math.max(6,Math.min(innerWidth-width-6,x)), top: Math.max(6, Math.min(innerHeight-height-6,y))}
}
function Button({label, icon, onClick, pressed}: {label: string, icon: string, onClick: () => void, pressed?: boolean}) {
  return <button type="button" className="editor-tool" aria-label={label} title={label} aria-pressed={pressed} onMouseDown={e => e.preventDefault()} onClick={onClick}><Icon name={icon} size={18}/></button>
}
function equalOutline(a: Chapter[], b: Chapter[]) {
  return a.length === b.length && a.every((s,i) => s.id === b[i].id && s.title === b[i].title && s.level === b[i].level && s.parent === b[i].parent)
}
function currentBlock(view: EditorView) {
  const { $from } = view.state.selection
  const pos = $from.depth ? $from.before(1) : $from.pos
  return {pos, node: view.state.doc.nodeAt(pos)}
}

// Only the status bar and the writer need each presence update and save
// acknowledgement. The manuscript itself depends on editability and binding.
const RoomContext = createContext<LiveSession | null>(null)
function RoomStatus({editor,onRoom}:{editor:TiptapEditor | null; onRoom:NonNullable<Props['onRoom']>}) {
  const live = useContext(RoomContext)
  useLayoutEffect(() => {
    if (!live || !editor) return
    const {dirty, lost, ready, version} = live
    onRoom({dirty, lost, ready, version, currentDoc: () => editor.getJSON() as Doc})
  }, [editor,onRoom,live?.dirty,live?.lost,live?.ready,live?.version])
  return live && <LiveBar live={live} editor={editor}/>
}

function Editor(props: Props & { ready:boolean; extensions:LiveSession['extensions'] }) {
  const propsRef = useRef(props)
  propsRef.current = props
  const shell = useRef<HTMLDivElement>(null)
  const uploader = useRef<HTMLInputElement>(null)
  const [outline, setOutline] = useState<Chapter[]>(() => {
    const parents: Chapter[] = []
    return (props.initialOutline || []).map(h => {
      while (parents.length && parents[parents.length - 1].level >= h.level) parents.pop()
      const entry = {id:h.id,title:h.text || '未命名章节',level:h.level,parent:parents.at(-1)?.id ?? null,start:0,end:0}
      parents.push(entry)
      return entry
    })
  })
  const [folded, setFolded] = useState<Set<string>>(readFolds)
  const [active, setActive] = useState('')
  const [poster,setPoster] = useState<string>()
  const [saveList,setSaveList] = useState<PMNode>()
  const [pageAction,setPageAction] = useState<PageAction>()
  const [note,setNote] = useState<NoteRange>()
  const [pickBlock,setPickBlock] = useState<PickBlock>()
  const [moving, setMoving] = useState<string | null>(null)
  const [gutter, setGutter] = useState<Gutter | null>(null)
  const [blockMenu, setBlockMenu] = useState<(Point & { id: string }) | null>(null)
  const [menu, reactSetMenu] = useState<Menu | null>(null)
  const pages = useMemo(() => new Map(props.pages.map(p => [p.id, p])), [props.pages])
  const blocks = useBlockReferences(menu,props.pageId)
  const options = useMemo(() => menu ? menuOptions(menu, pages, blocks.hits) : [], [menu, pages, blocks.hits])
  const selectedOption = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<Menu | null>(null)
  const setMenu = (value: Menu | null) => { menuRef.current = value; reactSetMenu(value) }
  const [floating, setFloating] = useState<Point | null>(null)
  const [link, setLink] = useState<string | null>(null)
  const [notice, setNotice] = useState<ReactNode>('')
  const [files, setFiles] = useState<PendingFile[]>([])
  const [gallery, setGallery] = useState(false)
  const [uploading, setUploading] = useState('')
  const uploads = useRef<{file:PendingFile, retry:boolean}[]>([])
  const busy = useRef(false)
  const drag = useRef<{doc:PMNode,id:string,multiple:boolean,from:number,sections?:Map<string,Chapter>}|null>(null)
  const [line, setLine] = useState<number | null>(null)
  const dropPosition = useRef(0)
  const fileKind = useRef<'image' | 'attachment'>('attachment')
  const uploadAt = useRef<number | null>(null)
  const dismissed = useRef<number | null>(null)
  const alive = useRef(true)
  const composing = useRef(false)
  const gutterFrame = useRef(0)
  const gutterParagraph = useRef<{id:string, dom:HTMLElement, observer:ResizeObserver} | null>(null)
  const hover = useRef<HTMLElement | null>(null)
  const lastHit = useRef<BlockHit | null>(null)
  const locator = useRef<Animation | null>(null)
  const protection = useEditProtection(props.userId, props.pageId, props.readOnly)
  const {ready, extensions} = props
  const live = !!props.onRoom
  const readOnly = !!props.readOnly || protection.locked || !ready
  const actions = useRef<{
    update:(view:EditorView, transaction?:Transaction)=>void, key:(e:KeyboardEvent, v:EditorView)=>boolean,
    fileDrop:(files:File[], pos:number)=>void, pasteFiles:(files:PasteFile[])=>void,
  }>({update:()=>{},key:()=>false,fileDrop:()=>{},pasteFiles:()=>{}})
  // Keep these callbacks stable across toolbar and presence updates. A new
  // props object makes Tiptap refresh the entire view, including Yjs.
  const editorProps = useMemo<EditorProps>(() => ({
    // Leave room for the sticky bar when moving the caret up with the keyboard.
    ...manuscriptScroll,
    attributes: { class:'editor-prose', lang:'zh-CN', 'aria-label':'文档正文', role:'textbox', 'aria-multiline':'true', spellcheck:'false' },
    handleKeyDown: (view, e) => actions.current.key(e,view),
    handleDOMEvents: {
      compositionstart: () => { composing.current = true; setMenu(null); setFloating(null); return false },
      compositionend: (view) => {
        composing.current = false
        // The commit can arrive before or after this DOM event.
        requestAnimationFrame(() => { if (!view.isDestroyed) actions.current.update(view) })
        return false
      },
    },
    handlePaste(view,e) {
      if (!view.editable) return false
      return pasteMedia(view,e,items=>actions.current.pasteFiles(items),setNotice)
    },
    handleDrop(view,e) {
      const files = Array.from(e.dataTransfer?.files || [])
      if (!files.length || !view.editable) return false
      actions.current.fileDrop(files,view.posAtCoords({left:e.clientX,top:e.clientY})?.pos ?? view.state.selection.from)
      return true
    },
  }), [])
  const editor = useEditor({
    // Wait until the lazy component has mounted before creating the editor view.
    immediatelyRender: false,
    extensions,
    content: live ? undefined : props.content ?? {type:'doc', content:[{type:'paragraph'}]},
    editable: !readOnly,
    shouldRerenderOnTransaction: false,
    enableCoreExtensions: manuscriptCore,
    editorProps,
    onFocus({editor}) { actions.current.update(editor.view) },
    onTransaction({editor, transaction}) {
      if (transaction.docChanged) lastHit.current = null
      // A selection replacement can put a new trigger at the same offset.
      if (dismissed.current !== null && transaction.docChanged && transaction.mapping.mapResult(dismissed.current).deleted)
        dismissed.current = null
      if (transaction.selectionSet || transaction.docChanged) actions.current.update(editor.view, transaction)
    },
    onUpdate({editor, transaction}) {
      const before = transaction.before, after = editor.state.doc
      if (live && transaction.doc === after && isRemotePlainParagraph(transaction)) return
      const path = transaction.doc === after ? editedTextPath(transaction) : undefined
      // Live content already goes through Yjs. Do not serialize the changed
      // block (or a complete incoming document) for an unused local draft.
      const patch = live ? undefined : blockEdit(before, after, path)
      if (path) {
        if (path.length === 1 && after.child(path[0]).type.name === 'heading') {
          const heading = after.child(path[0])
          setOutline(old => old.map(c => c.id === heading.attrs.id
            ? {...c, title:heading.textContent || '未命名章节'} : c))
        }
      } else {
        let headings = live
        if (patch) {
          headings = patch.blocks.some(block => block.type === 'heading')
          for (let i = patch.from; !headings && i < patch.from + patch.removed; i++)
            headings = before.child(i).type.name === 'heading'
        }
        if (headings) {
          const next = chapters(after)
          setOutline(old => equalOutline(old,next) ? old : next)
        }
      }
      if (patch) propsRef.current.onChange(patch, before, after)
    },
  })
  useLayoutEffect(() => {
    props.activeEditor.current = editor
    return () => { props.activeEditor.current = null }
  }, [editor, props.activeEditor])
  useLayoutEffect(() => {
    if (!editor) return
    const plugin=listFolding(props.userId,props.pageId)
    editor.registerPlugin(plugin)
    return () => { if (!editor.isDestroyed) editor.unregisterPlugin(plugin.spec.key!) }
  },[editor,props.userId,props.pageId])
  useLayoutEffect(()=>{
    if (!editor) return
    const plugin=excerptPlugin(props.pageId,(id,block)=>propsRef.current.onOpenPage(id,block))
    editor.registerPlugin(plugin)
    return ()=>{if (!editor.isDestroyed) editor.unregisterPlugin(plugin.spec.key!)}
  },[editor,props.pageId])
  const selection=useBlockRange(editor,readOnly,()=>setBlockMenu(null),setNotice)
  const {batch}=selection
  const { numbers, toggleNumbering } = useHeadingNumbers(editor, outline)
  const inlineMenu = inlineCommand(menu)
  const blockResults = menu?.kind==='blockReference' || menu?.kind==='embed'
  const referenceMenu = menu?.kind === 'reference' || blockResults
  const activeOption = menu && options[menu.selected] ? 'editor-command-' + menu.selected : undefined
  useLayoutEffect(() => {
    if (!editor || !inlineMenu) return
    const dom = editor.view.dom
    dom.setAttribute('aria-controls', 'editor-commands')
    if (activeOption) dom.setAttribute('aria-activedescendant', activeOption)
    return () => {
      dom.removeAttribute('aria-controls')
      dom.removeAttribute('aria-activedescendant')
    }
  }, [editor, inlineMenu, activeOption])
  // Keep the highlighter visible after filtering as well as arrow navigation.
  // Scrolling the option into view must not scroll the document underneath.
  useLayoutEffect(() => {
    const row = selectedOption.current
    if (!row?.parentElement) return
    const list = row.parentElement
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight
  }, [menu, options])
  const format = useEditorState({
    editor,
    selector: ({editor: ed}) => {
      if (!ed) return null
      const {selection, storedMarks} = ed.state
      const {$from, empty} = selection
      // A top-level text caret cannot be in a table. isActive('table')
      // otherwise walks from the beginning of the document to the cursor.
      const table = !(empty && $from.depth === 1 && $from.parent.isTextblock) && ed.isActive('table')
      const marks = empty ? storedMarks ?? $from.marks() : null
      const active = (name: string) => marks ? marks.some(mark => mark.type.name === name) : ed.isActive(name)
      return {
        bold: active('bold'), italic: active('italic'), link: active('link'), table,
        canMerge: table && ed.can().mergeCells(),
        canSplit: table && ed.can().splitCell(),
        level: $from.parent.type.name === 'heading' ? $from.parent.attrs.level : undefined,
      }
    },
  })
  function remeasureParagraph() {
    // An outstanding pointer or selection request takes priority.
    if (gutterParagraph.current && !gutterFrame.current && editor && !editor.isDestroyed)
      queueGutter(editor.view, null)
  }
  function showGutter(view: EditorView, pos: number, pointed?: BlockHit) {
    const node = pointed?.node ?? view.state.doc.nodeAt(pos)
    const dom = pointed?.top ?? view.nodeDOM(pos)
    const watched = gutterParagraph.current
    if (watched && (pointed || watched.dom !== dom || watched.id !== node?.attrs.id)) {
      watched.observer.disconnect()
      gutterParagraph.current = null
    }
    if (!node?.attrs.id || !(dom instanceof HTMLElement) || !shell.current) return
    // Wrapping, font changes and content above the selection can change
    // geometry. Watch just the selected paragraph and its container.
    if (!pointed && !gutterParagraph.current && node.type.name === 'paragraph' && typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(remeasureParagraph)
      gutterParagraph.current = {id:node.attrs.id,dom,observer}
      observer.observe(dom)
      observer.observe(shell.current)
    }
    const rect = dom.getBoundingClientRect()
    let y = rect.top + Math.min(8,Math.max(0,(rect.height-24)/2))
    // A deep link may land midway through a tall list. Keep its handle below the sticky toolbar.
    if (node.type.name.endsWith('List')) {
      const start = shell.current.closest('.ws-document')?.getBoundingClientRect().top ?? 0
      y = Math.min(rect.bottom-24, Math.max(y,start+64))
    }
    const top = y-shell.current.getBoundingClientRect().top
    const chapter = node.type.name === 'heading'
    setGutter(old => old && old.id === node.attrs.id && old.chapter === chapter && Math.abs(old.top-top)<1 ? old : {id:node.attrs.id,top,chapter})
  }
  // Selection and pointer updates share a frame. Read live geometry only
  // once, since wrapping, scrolling a list or loading an image can move it.
  function queueGutter(view: EditorView, top: HTMLElement | null) {
    hover.current = top
    if (gutterFrame.current) return
    gutterFrame.current = requestAnimationFrame(() => {
      gutterFrame.current = 0
      const target = hover.current
      hover.current = null
      if (view.isDestroyed || !view.editable || composing.current || view.composing || drag.current) return
      if (target) {
        const pointed = hit(target)
        if (pointed) showGutter(view, pointed.pos, pointed)
      } else if (view.hasFocus()) {
        const {$from} = view.state.selection
        showGutter(view, $from.depth ? $from.before(1) : $from.pos)
      }
    })
  }
  function refreshSelection(view:EditorView, transaction?:Transaction) {
    if (view.isDestroyed || readOnly || composing.current || view.composing || !view.hasFocus()) return
    const {$from,from,to,empty} = view.state.selection
    // Skip the DOM lookup and layout reads only for an inline edit inside
    // the measured paragraph. Structural edits and focus changes still measure.
    const watched = gutterParagraph.current
    if (!watched || gutterFrame.current || !empty || $from.depth !== 1 ||
        watched.id !== $from.parent.attrs.id || watched.dom.parentElement !== view.dom ||
        !transaction || transaction.doc !== view.state.doc || editedTextPath(transaction)?.[0] !== $from.index(0))
      queueGutter(view, null)
    // Keep the slash menu current for the next key.
    if (empty || !($from.parent.isTextblock)) setFloating(null)
    else {
      const at = view.coordsAtPos(from), end = view.coordsAtPos(to)
      setFloating({x: (at.left+end.left)/2-110,y:at.top-41})
    }
    const typed = empty ? typedCommand($from) : undefined
    const old = menuRef.current
    if (!typed || typed.start !== dismissed.current) dismissed.current = null
    if (typed && dismissed.current === null) {
      const rect = view.coordsAtPos(from)
      const selected = old?.kind === typed.kind && old.query === typed.query ? old.selected : 0
      setMenu({...typed, x: rect.left - 4, y: rect.bottom + 5, selected})
    } else if (inlineCommand(old)) setMenu(null)
  }
  actions.current.update = refreshSelection
  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      cancelAnimationFrame(gutterFrame.current)
      gutterParagraph.current?.observer.disconnect()
      gutterParagraph.current = null
      hover.current = lastHit.current = null
      locator.current?.cancel()
      gutterFrame.current = 0
    }
  }, [editor])
  useEffect(() => {
    if (!editor || !ready) return
    const initial = chapters(editor.state.doc)
    setOutline(cached => equalOutline(cached,initial) ? cached : initial)
    applyFold(editor.view,readFolds())
    const page = pageKey()
    storedFiles(page).then(restored => { if (alive.current && pageKey()===page) setFiles(restored) }).catch(()=>{})
  },[editor,ready])
  useLayoutEffect(() => {
    editor?.setEditable(!readOnly, false)
    if (!readOnly) return
    setGallery(false)
    setSaveList(undefined)
    setPageAction(undefined)
    // Close desktop controls that can dispatch commands even on a non-editable view.
    setMenu(null)
    setBlockMenu(null)
    setFloating(null)
    setLink(null)
    setMoving(null)
    setNote(undefined)
    setPickBlock(undefined)
    drag.current = null
    setLine(null)
  }, [editor, readOnly])
  const saveFolds = useCallback((ids:Set<string>) => {
    setFolded(ids)
    if (editor) applyFold(editor.view,ids)
    try { localStorage.setItem('thinkflow-folds:'+pageKey(),JSON.stringify([...ids])) } catch { /* Folding remains available for this session. */ }
  }, [editor])
  function jumpTo(id:string, writeHash:boolean, focus = true, highlight = true) {
    if (!editor || editor.isDestroyed) return
    locator.current?.cancel()
    const {view} = editor, pos = blockOffset(view.state.doc,id)
    if (pos === null) { setNotice('这个内容块已移除。'); return }
    revealList(view,pos)
    const next = readFolds()
    for (const c of chapters(view.state.doc)) if (c.start < pos && c.end > pos) next.delete(c.id)
    if (next.size !== folded.size || [...next].some(item => !folded.has(item))) saveFolds(next)
    if (focus && !readOnly) {
      const node = view.state.doc.nodeAt(pos)
      const caret = node?.isTextblock ? pos+1+node.content.size : pos
      view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(caret))))
      // Sync the DOM selection as well, otherwise the browser can restore the pre-jump caret.
      view.focus()
    }
    const dom = view.nodeDOM(pos)
    if (dom instanceof Element) {
      dom.scrollIntoView({block:'start',behavior:'instant'})
      // Animate the rendered block only. DOM attributes in contenteditable can
      // become ProseMirror input and must not be used for transient feedback.
      if (highlight && dom.animate) {
        const still = matchMedia('(prefers-reduced-motion: reduce)').matches
        const mark = {backgroundColor: 'var(--ws-tint)', boxShadow: '-3px 0 var(--ws-strong)'}
        locator.current = dom.animate([mark, still ? mark : {}], {
          id: 'thinkflow-locate', duration: still ? 1200 : 700, easing: 'ease-out',
        })
      }
    }
    setActive(id)
    if (writeHash) history.replaceState(history.state,'',location.pathname+location.search+'#b-'+encodeURIComponent(id))
    if (props.outlineDrawerOpen) {
      props.onCloseOutline()
      // The editor is inert until the temporary outline closes.
      if (focus && !readOnly) requestAnimationFrame(() => { if (!view.isDestroyed) view.focus() })
    }
  }
  const jumpFn = useRef(jumpTo)
  jumpFn.current = jumpTo
  useEffect(() => {
    if (!editor) return
    const el = editor.view.dom
    const reveal = (event:Event) => jumpFn.current((event as CustomEvent<string>).detail,false,false,false)
    el.addEventListener('thinkflow:footnote',reveal)
    return () => el.removeEventListener('thinkflow:footnote',reveal)
  },[editor])
  useEffect(() => {
    if (!editor) return
    const follow = () => {
      const hash = location.hash.slice(1)
      if (hash.startsWith('b-')) jumpFn.current(hash.slice(2),false,false)
    }
    // Workspace passes a jump for deep links as well as search results.
    const frame = propsRef.current.jump ? 0 : requestAnimationFrame(follow)
    window.addEventListener('hashchange',follow)
    return () => { cancelAnimationFrame(frame); window.removeEventListener('hashchange',follow) }
  },[editor])
  useEffect(() => { if (editor && ready && props.jump?.id) jumpFn.current(props.jump.id,true) },[editor,ready,props.jump?.seq,props.jump?.id])
  useEffect(() => {
    if (!editor) return
    const collect = () => Array.from(editor.view.dom.querySelectorAll<HTMLElement>(
      ':scope > :is(h1,h2,h3,h4,h5,h6)[data-id]:not(.editor-fold-hidden)',
    ))
    let headings = collect()
    let frame = 0
    let scrollRoot:HTMLElement|null = editor.view.dom.parentElement
    while (scrollRoot && !/(auto|scroll)/.test(getComputedStyle(scrollRoot).overflowY)) scrollRoot=scrollRoot.parentElement
    const scan = () => {
      frame=0
      if (editor.isDestroyed) return
      const line = (scrollRoot?.getBoundingClientRect().top ?? 0)+100
      let heading = headingAtLine(headings, line)
      if (headings.length && !heading?.isConnected) {
        // The view may have replaced a heading without changing its title.
        headings = collect()
        heading = headingAtLine(headings, line)
      }
      setActive(heading?.dataset.id || '')
    }
    const scroll = (event:Event) => {
      if (event.target instanceof Element && event.target.closest('.editor-outline,.editor-popup')) return
      if (!frame) frame=requestAnimationFrame(scan)
      if (!inlineCommand(menuRef.current)) setMenu(null)
      setFloating(null); setBlockMenu(null)
    }
    scan()
    document.addEventListener('scroll',scroll,true); window.addEventListener('resize',scroll)
    return () => { document.removeEventListener('scroll',scroll,true); window.removeEventListener('resize',scroll); cancelAnimationFrame(frame) }
  },[editor,outline,folded,numbers])
  useEffect(() => {
    const click=(e:PointerEvent) => {
      if (e.target instanceof Element && !e.target.closest('.editor-popup,.editor-gutter,.editor-toolbar,.editor-float,.editor-modal,.editor-prose')) {
        setMenu(null); setBlockMenu(null); setFloating(null)
      }
    }
    document.addEventListener('pointerdown',click)
    return ()=>document.removeEventListener('pointerdown',click)
  },[])
  const jump = useCallback((id:string) => jumpFn.current(id,true), [])
  const navigation = useMemo(() => ({items: outline, jump, numbers}), [outline, jump, numbers])
  const fold = useCallback((id:string) => {
    const ids = new Set(folded)
    if (!ids.delete(id)) { jumpFn.current(id,false,false,false); ids.add(id) }
    saveFolds(ids)
  }, [folded, saveFolds])
  const move = useCallback((source:string,target:string,after:boolean) => {
    if (editor && moveSection(editor.view,source,target,after)) jump(source)
  }, [editor, jump])
  function openFiles(kind:'image'|'attachment',at:number) {
    fileKind.current=kind; uploadAt.current=at
    if (uploader.current) { uploader.current.accept = kind==='image' ? 'image/png,image/jpeg,image/webp,image/gif,image/avif' : ''; uploader.current.click() }
  }
  function markerRange(p:PendingFile, view:EditorView) {
    const pos = p.placeholder ? blockOffset(view.state.doc,p.placeholder) : null
    if (pos === null) return null
    const node = view.state.doc.nodeAt(pos)!
    const intact = node.type.name === 'paragraph' && node.textContent === '待上传：'+p.alt
    return {from:intact ? pos : pos + node.nodeSize, to:pos + node.nodeSize}
  }
  async function removePending(p:PendingFile) {
    await storeFile(p,true)
    setFiles(old=>old.filter(item=>item.id!==p.id))
  }
  async function sendFile(p:PendingFile, current:TiptapEditor, retry=false) {
    const {view} = current
    const active = () => alive.current && !current.isDestroyed && p.page === pageKey()
    function comparedSource() {
      const pos = p.compareId ? blockOffset(view.state.doc,p.compareId) : null
      return pos !== null ? view.state.doc.nodeAt(pos)?.attrs.src : null
    }
    const existing = p.placeholder ? blockOffset(view.state.doc,p.placeholder) : null
    const inserted = existing === null ? null : view.state.doc.nodeAt(existing)
    // A previous insertion can succeed even if deleting its IndexedDB entry failed.
    if ((inserted && ['image','attachment'].includes(inserted.type.name)) ||
        (retry && blockOffset(view.state.doc,p.id) !== null)) {
      await removePending(p)
      return
    }
    const src = comparedSource()
    if (src && await samePicture(p.file,src)) {
      if (!active()) return
      if (comparedSource() === src) {
        const marker = markerRange(p,view)
        if (marker && marker.from < marker.to) current.commands.deleteRange(marker)
        await removePending(p)
        return
      }
    }
    if (!active()) return
    const asset = await propsRef.current.onUpload(p.file)
    const isImage = p.kind === 'image' && /^image\/(png|jpeg|webp|gif|avif)$/i.test(asset.mime)
    let dimensions: {width:number, height:number} | undefined
    if (isImage && typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(p.file)
        dimensions = {width:bitmap.width, height:bitmap.height}
        bitmap.close()
      } catch { /* Some browsers can display formats their bitmap decoder cannot open. */ }
    }
    if (!active()) return
    const anchor = p.anchor ? blockOffset(view.state.doc,p.anchor) : null
    const pos = pendingKey.getState(view.state)?.get(p.id) ?? (anchor!==null ? anchor+(view.state.doc.nodeAt(anchor)?.nodeSize||0) : view.state.doc.content.size)
    const marker = markerRange(p,view)
    const id = marker && marker.from < marker.to ? p.placeholder : p.id
    const node=isImage ? {type:'image',attrs:{id,src:'/api/assets/'+asset.id,assetId:asset.id,alt:p.alt || asset.name,...dimensions}} : {type:'attachment',attrs:{id,assetId:asset.id,name:asset.name}}
    if (p.placeholder && !marker && !retry) throw new Error('待上传位置已移除，可在光标处重试。')
    const range = marker ?? (p.placeholder && retry ? view.state.selection.from : pos)
    if (!current.commands.insertContentAt(range,node,{updateSelection:false})) throw new Error('插入文件失败，请重试。')
    view.dispatch(view.state.tr.setMeta(pendingKey,{id:p.id}))
    await removePending(p)
  }
  async function enqueue(file:PendingFile, retry=false) {
    if (!editor || !alive.current || editor.isDestroyed || file.page !== pageKey()) return
    uploads.current.push({file,retry})
    if (busy.current) return
    busy.current=true
    try {
      // Drain newly added batches too. Failed files stay in IndexedDB for
      // explicit retry, without stopping or retrying the rest of the queue.
      while (uploads.current.length && alive.current && !editor.isDestroyed && file.page === pageKey()) {
        const job = uploads.current.shift()!
        setUploading(job.file.id)
        try { await sendFile(job.file,editor,job.retry) }
        catch (err) {
          if (alive.current) setNotice('文件尚未插入。'+(err instanceof Error ? err.message : '请重试上传。'))
        }
      }
    } finally {
      busy.current=false
      if (alive.current) setUploading('')
    }
  }
  function queueFiles(input:File[], pos:number, kind?:'image'|'attachment', pasted?: PasteFile[]) {
    if (!editor || readOnly || !input.length) return
    const entries = input.map((file,i) => ({
      placeholder:pasted?.[i].placeholder, alt:pasted?.[i].alt, compareId:pasted?.[i].compareId,
      page:pageKey(), id:uuid(), file, kind:kind ?? (file.type.startsWith('image/') ? 'image' as const : 'attachment' as const),
      anchor:currentBlock(editor.view).node?.attrs.id,
    }))
    // Register every insertion point immediately. IndexedDB serializes writes
    // to this store, so newly persisted files are queued in selection order.
    for (const p of entries) {
      editor.view.dispatch(editor.state.tr.setMeta(pendingKey,{id:p.id,pos}))
      void storeFile(p).then(()=>{
        if (!alive.current || editor.isDestroyed || p.page !== pageKey()) return
        setFiles(old=>old.some(item=>item.id===p.id) ? old : [...old,p])
        void enqueue(p)
      },()=>{
        if (!alive.current || editor.isDestroyed || p.page !== pageKey()) return
        editor.view.dispatch(editor.state.tr.setMeta(pendingKey,{id:p.id}))
        setNotice('无法暂存文件「'+p.file.name+'」，请检查本机存储空间后重新选择。')
      })
    }
  }
  actions.current.pasteFiles=items=>queueFiles(items.map(item=>item.file),editor?.state.selection.from ?? 0,undefined,items)
  actions.current.fileDrop=queueFiles
  function choose(key:string) {
    if (!editor?.isEditable) return
    const m=menuRef.current
    setMenu(null); setFloating(null); setBlockMenu(null)
    if (m?.kind==='embed') {
      const typed=typedCommand(editor.state.selection.$from)
      if (typed?.kind!=='embed' || typed.start!==m.start || typed.query!==m.query ||
          !blocks.hits.some(h=>'/p/'+h.pageId+'#b-'+h.blockId===key)) return
      const tr=embedLink(editor.state,key,props.pageId)
      if (tr) commitBlock(editor.view,tr)
      editor.view.focus()
      return
    }
    if (key==='embed') {
      const {selection,doc,tr,schema}=editor.state
      const {$from}=selection
      let caret:number
      if (m?.kind==='plus' && m.anchor) {
        const at=blockOffset(doc,m.anchor)
        if (at===null) return
        const end=at+doc.nodeAt(at)!.nodeSize
        tr.insert(end,schema.node('paragraph',{id:uuid()},schema.text('{{')))
        caret=end+3
      } else {
        const from=m?.kind==='slash'?m.start:selection.from
        if (!selection.empty || $from.depth!==1 || $from.parent.type.name!=='paragraph' ||
            from!==$from.start() || selection.from!==$from.end() ||
            (m?.kind==='slash' && typedCommand($from)?.query!==m.query)) {
          setNotice('请在单独的空段落中嵌入原文。')
          return
        }
        tr.replaceWith(from,selection.from,schema.text('{{'))
        caret=from+2
      }
      editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc,caret)))
      editor.view.focus()
      refreshSelection(editor.view)
      return
    }
    if (m?.kind === 'reference' || m?.kind === 'blockReference') {
      const choice = m.kind === 'reference' ? pages.get(key)?.title : options.find(o => o.key === key)?.label
      const href = m.kind === 'reference' ? '/p/' + key : key
      const { $from, empty } = editor.state.selection
      const typed = typedCommand($from)
      if (!choice || !validHref(href) || !empty || typed?.kind !== m.kind || typed.start !== m.start || typed.query !== m.query) return
      editor.chain().insertContentAt({from:m.start, to:$from.pos}, {
        type: 'text', text: choice, marks: [{type: 'link', attrs: {href}}],
      }).unsetMark('link').setMeta('preventAutolink', true).run()
      editor.view.focus()
      return
    }
    if ((key==='search' || key==='graph' || key==='mindmap' || key==='present') && props.openTool) {
      if (m?.kind==='slash') {
        const {selection,tr}=editor.state
        const typed=typedCommand(selection.$from)
        if (!selection.empty || typed?.kind!=='slash' || typed.start!==m.start || typed.query!==m.query) return
        editor.view.dispatch(tr.delete(m.start,selection.from))
      }
      props.openTool(key)
      return
    }
    if (key.startsWith('convert:') && m?.kind === 'slash') {
      const {selection}=editor.state
      const {$from,from}=selection
      const typed=typedCommand($from)
      if (!selection.empty || typed?.kind!=='slash' || typed.start!==m.start || typed.query!==m.query) {
        setNotice('正文已更新，请重新选择转换方式。')
        return
      }
      const tr=$from.depth===1 && convertBlock(editor.state,$from.before(),key.slice(8),{start:m.start,end:from})
      if (!tr) setNotice('请在列表、表格或引用以外的正文和标题中转换。')
      else commitBlock(editor.view,tr)
      editor.view.focus()
      return
    }
    if (key==='page' && props.createChild) {
      const {selection,doc}=editor.state
      const {$from}=selection
      if (m?.kind==='plus' && m.anchor) {
        const at=blockOffset(doc,m.anchor)
        if (at===null) return
        const end=at+doc.nodeAt(at)!.nodeSize
        setPageAction({kind:'child',doc,from:end,to:end,afterBlock:true})
        return
      }
      const from=m?.kind==='slash'?m.start:selection.from
      if (!selection.empty || $from.depth!==1 || $from.parent.type.name!=='paragraph' ||
          from!==$from.start() || selection.from!==$from.end()) {
        setNotice('请在单独的空段落中新建子页。')
        return
      }
      if (m?.kind==='slash') dismissed.current=m.start
      setPageAction({kind:'child',doc,from,to:selection.from})
      return
    }
    if (key === 'toc' && m?.kind !== 'plus' && editor.state.selection.$from.depth > 1) {
      setNotice('请在列表、引用或表格外的正文中插入页面目录。')
      editor.view.focus()
      return
    }
    if (key === 'snippet' || key === 'footnote') {
      const {doc,selection} = editor.state
      let from = m?.kind === 'slash' ? m.start : selection.from
      let to = selection.from
      if (m?.kind === 'plus' && m.anchor) {
        const at = blockOffset(doc,m.anchor)
        if (at === null) return
        from = to = at + doc.nodeAt(at)!.nodeSize
      } else if (selection.$from.parent.type.spec.code || !selection.empty) {
        setNotice('请先将光标放在要插入内容的正文位置。')
        return
      }
      if (m?.kind === 'slash') {
        const typed=typedCommand(selection.$from)
        if (typed?.kind!=='slash' || typed.start!==m.start || typed.query!==m.query) return
        dismissed.current = m.start
      }
      if (key==='footnote') setNote({doc,from,to})
      else setPickBlock({kind:'snippet',doc,from,to})
      return
    }
    let chain=editor.chain()
    if (m?.kind==='slash') chain=chain.deleteRange({from:m.start,to:editor.state.selection.from})
    if (m?.kind==='plus' && m.anchor) {
      const pos=blockOffset(editor.state.doc,m.anchor)
      if (pos!==null) {
        const end=pos+editor.state.doc.nodeAt(pos)!.nodeSize
        chain=chain.insertContentAt(end,{type:'paragraph'}).setTextSelection(end+1)
      }
    }
    let success=true
    if (/^h[1-6]$/.test(key)) success=chain.setHeading({level:+key[1] as 1|2|3|4|5|6}).run()
    else switch(key) {
      case 'rule': success=chain.setHorizontalRule().run(); break
      case 'toc': success=chain.command(({tr}) => insertContents(tr)).run(); break
      case 'p': success=chain.setParagraph().run(); break
      case 'bullet': success=chain.toggleBulletList().run(); break
      case 'ordered': success=chain.toggleOrderedList().run(); break
      case 'task': success=chain.toggleTaskList().run(); break
      case 'quote': success=chain.toggleBlockquote().run(); break
      case 'mermaid': success=chain.setCodeBlock({language:'mermaid'}).run(); break
      case 'code': success=chain.toggleCodeBlock().run(); break
      case 'table': {
        const size = tableSize(m?.query ?? '') ?? {rows: 3, cols: 3}
        success = chain.insertTable({...size, withHeaderRow: true}).run()
        break
      }
      case 'date': case 'time': case 'week': case 'now':
        success = chain.insertContent({type: 'text', text: localStamp(key)}).run()
        break
      case 'recent':
        chain.run()
        setGallery(true)
        return
      case 'image': case 'file':
        chain.run(); editor.view.focus(); openFiles(key==='image' ? 'image':'attachment',editor.state.selection.from); return
    }
    // The palette input is still focused until React removes it. Deliver the next
    // input to the committed ProseMirror selection in this event, before the next frame.
    editor.view.focus()
    if (!success) setNotice('这个位置无法插入所选内容块。')
  }
  actions.current.key = (event, view) => {
    if (readOnly || composing.current || view.composing || event.isComposing || event.keyCode===229) return false
    const m=menuRef.current
    if (!m && event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      const {$from, $to} = view.state.selection
      // Only handle a paragraph directly in a task. Keep native code-block
      // and table commands, and never toggle an ancestor of a nested task.
      if ($from.depth > 1 && $from.parent.type.name === 'paragraph' && $from.sameParent($to)) {
        const task = $from.node(-1)
        if (task.type.name === 'taskItem') {
          view.dispatch(view.state.tr.setNodeAttribute($from.before(-1), 'checked', !task.attrs.checked))
          return true
        }
      }
    }
    if (!m && editor && (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey &&
        /^Digit[0-6]$/.test(event.code) && ['paragraph','heading'].includes(view.state.selection.$from.parent.type.name)) {
      const level = Number(event.code.slice(-1))
      return level ? editor.commands.setHeading({level:level as 1|2|3|4|5|6}) : editor.commands.setParagraph()
    }
    if (!m) return false
    if (event.key==='Escape') {
      if (inlineCommand(m)) dismissed.current = m.start
      setMenu(null); return true
    }
    const items = menu === m ? options : menuOptions(m, pages, m.query === menu?.query ? blocks.hits : [])
    if (!items.length) return false
    if (event.key==='ArrowDown' || event.key==='ArrowUp') {
      setMenu({...m,selected:(m.selected+items.length+(event.key==='ArrowDown'?1:-1))%items.length})
      return true
    }
    if (event.key==='Enter') { choose(items[m.selected%items.length].key); return true }
    return false
  }
  function hit(target:EventTarget|null) {
    if (!editor || !(target instanceof Element)) return null
    const top=target.closest<HTMLElement>('.editor-prose > *')
    if (!top || top.parentElement !== editor.view.dom) return null
    const previous = lastHit.current
    if (previous?.top === top && previous.doc === editor.state.doc) return previous
    const index=Array.prototype.indexOf.call(editor.view.dom.childNodes,top)
    const pos=editor.view.posAtDOM(editor.view.dom,index),node=editor.state.doc.nodeAt(pos)
    lastHit.current = node ? {pos,node,top,doc:editor.state.doc} : null
    return lastHit.current
  }
  function toolbarMenu(button:HTMLElement) {
    if (menu?.kind === 'toolbar') { setMenu(null); return }
    const r=button.getBoundingClientRect()
    setMenu({kind:'toolbar',query:'',selected:0,start:0,x:r.left,y:r.bottom+4})
    setBlockMenu(null)
  }
  function startDrag(e:React.DragEvent,id:string) {
    if (!editor?.isEditable) return
    const doc=editor.state.doc, pos=blockOffset(doc,id)
    if (pos===null) {e.preventDefault(); return}
    const multiple=!!batch && batch.doc===doc && pos>=batch.from && pos<batch.to
    if (batch && !multiple) selection.clear()
    const sections = !multiple && doc.nodeAt(pos)?.type.name==='heading'
      ? new Map(chapters(doc).map(section=>[section.id,section])) : undefined
    drag.current={id,doc,multiple,from:pos,sections}
    e.dataTransfer.effectAllowed='move'
    e.dataTransfer.setData('application/x-manuscript-block',id)
    setBlockMenu(null)
    setMenu(null)
  }
  function dropAt(e:React.DragEvent, commit:boolean) {
    if (!drag.current || !editor?.isEditable || !shell.current) return
    e.preventDefault(); e.stopPropagation()
    const {doc,id,multiple,from,sections}=drag.current
    if (editor.state.doc!==doc || (multiple && !batch)) {
      setLine(null)
      if (commit) setNotice('正文或选区已变化，请重新选择。')
      return
    }
    const target=hit(e.target)
    if (!target) { setLine(null); return }
    const rect=target.top.getBoundingClientRect()
    const after=e.clientY>=rect.top+rect.height/2
    dropPosition.current=target.pos+(after ? target.node.nodeSize:0)
    const source=editor.state.doc.nodeAt(from)!
    if (!commit) {
      let edge = after ? rect.bottom : rect.top
      if (multiple && batch) {
        if (dropPosition.current>=batch.from && dropPosition.current<=batch.to) { setLine(null); return }
      } else if (sections) {
        const a=sections.get(id), b=sections.get(target.node.attrs.id)
        if (!a || !b || a.id===b.id || a.parent!==b.parent || a.level!==b.level) { setLine(null); return }
        if (after) {
          const following = editor.view.nodeDOM(b.end)
          edge=following instanceof Element ? following.getBoundingClientRect().top : editor.view.dom.getBoundingClientRect().bottom
        }
      }
      setLine(edge-shell.current.getBoundingClientRect().top)
      return
    }
    if (multiple) selection.apply(dropPosition.current)
    else if (source.type.name!=='heading') moveRange(editor.view,from,from+source.nodeSize,dropPosition.current)
    else if (!moveSection(editor.view,id,target.node.attrs.id,after)) setNotice('请拖到同一父章节下的同级标题之前或之后。')
    drag.current=null; setLine(null); setBlockMenu(null)
  }
  async function copyBlockLink(id: string) {
    const url = location.origin + location.pathname + '#b-' + encodeURIComponent(id)
    try {
      await navigator.clipboard.writeText(url)
      setNotice('已复制块链接。')
    } catch {
      setNotice(<>请手动复制块链接<input aria-label="块链接" readOnly autoFocus value={url} onFocus={e=>e.currentTarget.select()} /></>)
    }
  }
  function blockAction(action:string) {
    if (!blockMenu || !editor) return
    const pos=blockOffset(editor.state.doc,blockMenu.id)
    if (pos===null) return
    const node=editor.state.doc.nodeAt(pos)!
    setBlockMenu(null)
    if (action==='poster') {
      setPoster(posterText(node))
    } else if (action==='saveList') {
      setSaveList(node)
    } else if (action==='convert') {
      setPickBlock({kind:'convert',doc:editor.state.doc,at:pos})
    } else if (action==='link') {
      void copyBlockLink(blockMenu.id)
    } else if (action==='copy' || action==='delete') {
      const tr = closeHistory(editor.state.tr)
      if (action==='copy') tr.insert(pos+node.nodeSize, duplicateFragment(Fragment.from(node)))
      else tr.deleteRange(pos, pos+node.nodeSize)
      editor.view.dispatch(tr)
      editor.view.dispatch(closeHistory(editor.state.tr))
      editor.view.focus()
    } else if (action==='move') setMoving(blockMenu.id)
    else if (action==='fold') fold(blockMenu.id)
  }
  const openLink=()=>{ setLink(String(editor?.getAttributes('link').href||'')); setFloating(null) }
  function posterSelection() {
    if (!editor?.isEditable) return
    setFloating(null)
    const {doc,selection}=editor.state
    const text=posterText(doc,selection.from,selection.to)
    if (text) setPoster(text)
    else setNotice('请先选取要生成海报的文字。')
  }
  function referenceSelection() {
    if (!editor?.isEditable) return
    const {selection,doc,schema}=editor.state
    const {from,to,$from,$to}=selection
    setFloating(null)
    if (!(selection instanceof TextSelection) || selection.empty || !$from.sameParent($to) ||
        $from.parent.type.spec.code || doc.rangeHasMark(from,to,schema.marks.code)) {
      setNotice('请在同一段中选择普通文字。')
      return
    }
    const query=doc.textBetween(from,to,' ',' ').trim()
    if (query) setPageAction({kind:'reference',doc,from,to,query})
  }
  const formatTools=(float=false)=><>
    <Button label={float?'选区加粗':'加粗'} icon="bold" pressed={format?.bold} onClick={()=>editor?.chain().focus().toggleBold().run()}/>
    <Button label={float?'选区斜体':'斜体'} icon="italic" pressed={format?.italic} onClick={()=>editor?.chain().focus().toggleItalic().run()}/>
    {float && editor && <HighlightTools editor={editor} user={props.userId}/>}
    {float && <Button label="生成文字海报" icon="poster" onClick={posterSelection}/>}
    {float && <Button label="引用页面" icon="page" onClick={referenceSelection}/>}
    <Button label={float?'选区链接':'插入链接'} icon="link" pressed={format?.link} onClick={openLink}/>
  </>
  const menuHeight = Math.min(270,innerHeight/2,Math.max(1,options.length)*(blockResults?84:34)) + 84
  const menuTop = menu && inlineMenu && menu.y+menuHeight>innerHeight && menu.y>menuHeight+36
    ? menu.y-menuHeight-36 : menu?.y ?? 0
  const blockAt = blockMenu && editor ? blockOffset(editor.state.doc,blockMenu.id) : null
  const block=blockAt!==null ? editor?.state.doc.nodeAt(blockAt) : null
  const convertible = canConvert(block)
  const listMenu=block && ['taskList','bulletList','orderedList'].includes(block.type.name)
  const canPoster=block && ['paragraph','heading','blockquote'].includes(block.type.name) && !!block.textContent.trim()
  const isHeadingMenu=blockMenu && outline.find(c=>c.id===blockMenu.id)
  return <div className={'editor-manuscript'+(props.desktopOutline?'':' outline-closed')+(outline.length || props.subpages.length?'':' outline-empty')+(readOnly?' is-reading':'')}>
    <div className="editor-work">
      {props.onRoom && <RoomStatus onRoom={props.onRoom} editor={editor}/>}
      <div className="ws-doc-heading">
        <h1 title={props.title}>{props.title}</h1>
        {editor && <PageDetails editor={editor} locked={protection.locked} toggle={props.readOnly ? undefined : protection.toggle}/>}
      </div>
      {!readOnly && <div className="editor-controls">
        <div className="editor-toolbar" role="toolbar" aria-label="正文工具栏">
          <button className="editor-insert" aria-expanded={menu?.kind==='toolbar'}
            title={format?.level ? '当前标题级别 H'+format.level+'，点击选择内容块' : '插入内容块'}
            onMouseDown={e=>e.preventDefault()} onClick={e=>toolbarMenu(e.currentTarget)}>
            {format?.level ? <b aria-hidden="true">H{format.level}</b> : <Icon name="plus"/>}
            插入<Icon name="chevron" size={14}/>
          </button>
          <i/>{formatTools()}<i/>
          <Button label="插入图片" icon="image" onClick={()=>choose('image')}/><Button label="插入表格" icon="table" pressed={format?.table} onClick={()=>choose('table')}/>
          <i/><Button label="撤销" icon="undo" onClick={()=>editor?.chain().focus().undo().run()}/><Button label="重做" icon="redo" onClick={()=>editor?.chain().focus().redo().run()}/>
          {editor && format?.table && <div className="editor-table-tools" role="group" aria-label="表格工具">
            <button disabled={!format.canMerge} title="拖选相邻单元格后合并" onMouseDown={e=>e.preventDefault()} onClick={()=>editor.chain().focus().mergeCells().run()}>合并单元格</button>
            <button disabled={!format.canSplit} title="将已合并的单元格拆分" onMouseDown={e=>e.preventDefault()} onClick={()=>splitDistinctCells(editor.view)}>拆分单元格</button>
            <button onMouseDown={e=>e.preventDefault()} onClick={()=>editor.chain().focus().addRowAfter().run()}>增加一行</button>
            <button onMouseDown={e=>e.preventDefault()} onClick={()=>editor.chain().focus().addColumnAfter().run()}>增加一列</button>
            <button onMouseDown={e=>e.preventDefault()} onClick={()=>editor.chain().focus().deleteRow().run()}>删除行</button>
            <button onMouseDown={e=>e.preventDefault()} onClick={()=>editor.chain().focus().deleteColumn().run()}>删除列</button>
          </div>}
        </div>
      </div>}
      {notice && <div className="editor-notice" role="status">{notice}<Button label="关闭提示" icon="close" onClick={()=>setNotice('')}/></div>}
      {files.length>0 && <div className="editor-uploads">{files.map(p=><div key={p.id}><Icon name="attach"/><span>{p.file.name}</span>{uploading===p.id?'上传中…':<><span>待上传</span><button disabled={!!uploading||readOnly} onClick={()=>{
        if (!busy.current) void enqueue(p,true)
      }}>重试</button><button disabled={!!uploading||readOnly} onClick={async()=>{try{await removePending(p)
        if (alive.current && editor && !editor.isDestroyed && p.page === pageKey()) {
          const marker = markerRange(p,editor.view)
          if (marker && marker.from < marker.to) editor.commands.deleteRange(marker)
        }}catch(e){setNotice(String(e))}}}>移除</button></>}</div>)}</div>}
      <div className="editor-paper" ref={shell} onLoadCapture={remeasureParagraph} onErrorCapture={remeasureParagraph} onMouseMove={e=>{
        if (readOnly || blockMenu || drag.current || !editor || !(e.target instanceof Element)) return
        const top = e.target.closest<HTMLElement>('.editor-prose > *')
        if (top) queueGutter(editor.view,top)
      }}
        onDragOverCapture={e=>dropAt(e,false)} onDropCapture={e=>dropAt(e,true)}>
        {gutter && !readOnly && <div className="editor-gutter" style={{top:gutter.top}}>
          <button type="button" aria-label="在块后插入" title="在块后插入" onMouseDown={e=>e.preventDefault()} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();setMenu({kind:'plus',anchor:gutter.id,query:'',start:0,selected:0,x:r.left,y:r.bottom});setBlockMenu(null)}}><Icon size={14} name="plus"/></button>
          <button type="button" draggable aria-label="块操作与拖动"
            title={batch ? '拖动 '+batch.count+' 块' : (gutter.chapter ? '拖动整章到同级标题前后' : '拖动此块排序')+'，点击后按住 Shift 再点另一手柄可多选'}
            onDragStart={e=>startDrag(e,gutter.id)}
            onDragEnd={()=>{drag.current=null;setLine(null)}}
            onClick={e=>{
              const pos=editor ? blockOffset(editor.state.doc,gutter.id) : null
              if (pos===null || !selection.select(pos,e.shiftKey)) return
              const r=e.currentTarget.getBoundingClientRect()
              setBlockMenu({id:gutter.id,x:r.left,y:r.bottom})
              setMenu(null)
              setFloating(null)
            }}><Icon size={15} name="grip"/></button>
        </div>}
        {line!==null && <div className="editor-drop-line" style={{top:line}}>
          <span>{batch ? '移动 '+batch.count+' 块' : gutter?.chapter ? '移动整章至此' : '移动此块至此'}</span>
        </div>}
        <div onClickCapture={e=>{
          if (!(e.target instanceof Element)) return
          const a=e.target.closest<HTMLAnchorElement>('a[href]')
          if (!a || !readOnly && !e.ctrlKey && !e.metaKey) return
          if (a.origin===location.origin && a.pathname===location.pathname && a.hash.startsWith('#b-')) {
            e.preventDefault(); jumpTo(a.hash.slice(3),true)
          } else if (a.origin === location.origin && (!a.hash || a.hash.startsWith('#b-')) && !a.search && a.pathname.startsWith('/p/') && validHref(a.pathname+a.hash)) {
            e.preventDefault()
            const id = a.pathname.slice(3).toLowerCase()
            if (!pages.has(id)) setNotice('页面不存在或无权查看。')
            else props.onOpenPage(id, a.hash.slice(3) || undefined)
          }
        }}>
          <ContentsNavigation.Provider value={navigation}><EditorContent editor={editor}/></ContentsNavigation.Provider>
        </div>
      </div>
      <Backlinks id={props.pageId} pages={props.pages} onOpen={props.onOpenPage} onReference={props.onReference} onGraph={props.onGraph}/>
    </div>
    <Previews editor={editor} pages={pages} userId={props.userId} pageId={props.pageId} readOnly={readOnly} onOpenPage={props.onOpenPage} onReference={props.onReference} />
    <Outline items={outline} numbers={numbers} toggleNumbering={toggleNumbering} subpages={props.subpages} onOpenPage={props.onOpenPage} active={active} folded={folded} readOnly={readOnly} open={props.outlineDrawerOpen} moving={moving} setMoving={setMoving}
      onClose={props.onCloseOutline} onJump={jump} onMove={move} onFold={fold}/>
    {note && editor && !readOnly && <FootnoteDialog editor={editor} range={note} close={()=>setNote(undefined)}/>}
    {gallery && editor && !readOnly && <RecentImages close={()=>setGallery(false)} insert={({id,name})=>{
      if (!editor.isEditable) return
      setGallery(false)
      if (!editor.chain().focus().insertContent({
        type:'image', attrs:{id:uuid(),assetId:id,src:'/api/assets/'+id,alt:name},
      }).run()) setNotice('请在普通段落中插入图片。')
    }}/>}
    <input ref={uploader} type="file" hidden multiple aria-label="选择上传文件" onChange={e=>{const files=Array.from(e.target.files||[]);e.target.value='';void queueFiles(files,uploadAt.current??editor?.state.selection.from??1,fileKind.current)}}/>
    {pageAction && editor && !readOnly && <PageActions editor={editor} request={pageAction} pages={pages}
      parent={props.pageId} create={props.createChild} close={()=>{
        setPageAction(undefined)
        requestAnimationFrame(()=>{ if (!editor.isDestroyed) editor.view.focus() })
      }} placed={(id,title,inserted)=>{
        if (editor.isDestroyed) return
        const path='/p/'+id
        setNotice(<>{inserted ? '已插入子页链接' : '正文已变更，未插入链接。子页已保留'}「{title}」
          <button className="editor-open-child" onClick={()=>{setNotice('');props.onReference(id)}}>在右侧打开</button>
          {!inserted && <input readOnly aria-label="子页链接" value={location.origin+path} onFocus={e=>e.currentTarget.select()}/>}
        </>)
        if (inserted && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
          editor.view.dom.querySelector('a[href="'+path+'"]')?.animate(
            [{backgroundColor:'var(--ws-tint)'},{backgroundColor:'transparent'}],{duration:950},
          )
        }
      }} />}
    {poster && <TextPoster text={poster} title={props.title} close={()=>setPoster(undefined)} />}
    {saveList && !readOnly && <SaveList source={saveList} close={message=>{
      setSaveList(undefined)
      if (message) setNotice(message)
    }}/>}
    {pickBlock && editor && <BlockPicker request={pickBlock} editor={editor} close={() => {
      setPickBlock(undefined)
      requestAnimationFrame(() => { if (!editor.isDestroyed) editor.view.focus() })
    }} />}
    {blockMenu && <div role="menu" className="editor-popup editor-block-menu" style={place(blockMenu.x,blockMenu.y,batch?156:(isHeadingMenu?238:listMenu?206:174)+(canPoster?32:0),182)} onKeyDown={e=>{if (e.key==='Escape')setBlockMenu(null)}}>
      {batch ? <>
        <button role="menuitem" disabled={!batch.from} onClick={()=>selection.apply('up')}>上移 {batch.count} 块</button>
        <button role="menuitem" disabled={batch.to===batch.doc.content.size} onClick={()=>selection.apply('down')}>下移 {batch.count} 块</button>
        <button role="menuitem" onClick={()=>selection.apply('copy')}>复制 {batch.count} 块</button>
        <button role="menuitem" onClick={selection.clear}>取消选择</button>
      </> : <>
      <button role="menuitem" disabled={!convertible} title={convertible ? '保留文字与链接' : '仅支持转换正文段落和标题'} onClick={()=>blockAction('convert')}>转换为…</button>
      <button role="menuitem" onClick={()=>blockAction('copy')}>创建块副本</button><button role="menuitem" onClick={()=>blockAction('link')}>复制块链接</button>
      {canPoster && <button role="menuitem" onClick={()=>blockAction('poster')}>生成文字海报</button>}
      {listMenu && <button role="menuitem" onClick={()=>blockAction('saveList')}>保存为我的清单</button>}
      {isHeadingMenu && <><button role="menuitem" onClick={()=>blockAction('fold')}>{folded.has(isHeadingMenu.id)?'展开章节':'折叠章节'}</button><button role="menuitem" onClick={()=>blockAction('move')}>移动整章…</button></>}
      <button role="menuitem" className="ws-danger" onClick={()=>blockAction('delete')}>删除此块</button>
      <small>按住 Shift 再点另一手柄多选</small>
      </>}
    </div>}
    {menu && <div className={'editor-popup editor-palette'+(referenceMenu?' editor-references':'')+(blockResults?' editor-block-references':'')} style={place(menu.x,menuTop,menuHeight,blockResults?374:referenceMenu?300:272)}>
      {menu.kind==='embed' ? <div className="editor-palette-query">嵌入原文 · 仅自己可预览，分享只含链接</div> :
      menu.kind==='blockReference' ? <div className="editor-palette-query">引用段落 · 插入所选摘录和链接</div> :
      menu.kind==='reference' ? <div className="editor-palette-query">引用页面 · 输入页名筛选</div> :
      menu.kind==='slash' ? <div className="editor-palette-query">{menu.query?'匹配「'+menu.query+'」':'插入内容块'}</div> :
        <input autoFocus aria-label="搜索内容块" aria-controls="editor-commands" aria-activedescendant={activeOption} placeholder="搜索内容块…" value={menu.query} onChange={e=>setMenu({...menu,query:e.target.value,selected:0})}
          onKeyDown={e=>{if (editor && actions.current.key(e.nativeEvent,editor.view)) e.preventDefault()}}/>}
      <div className="editor-options" id="editor-commands" role="listbox" aria-label={menu.kind==='embed'?'嵌入原文':menu.kind==='blockReference'?'引用段落':menu.kind==='reference'?'引用页面':'插入内容块'}>{options.map(({key,label,sign,hint},i)=>
        <OptionGroup key={key}>
        {sign==='panel' && options[i-1]?.sign!=='panel' && <span role="presentation">打开工具</span>}
        {sign!=='panel' && options[i-1]?.sign==='panel' && <span role="presentation">插入内容</span>}
        <button type="button" ref={i===menu.selected ? selectedOption : null} id={'editor-command-'+i} tabIndex={-1} role="option" title={label+' · '+hint} aria-selected={i===menu.selected} className={'editor-option'+(i===menu.selected?' selected':'')} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(key)}>
          <b aria-hidden="true">{sign === 'T' || sign.startsWith('H') ? sign :
            sign === 'clock' || sign === 'today' ? <WorkspaceIcon name={sign}/> : <Icon name={sign} size={18}/>}</b><span>{label}</span><small aria-hidden="true">{hint}</small>
        </button></OptionGroup>)}
        {!options.length && <span>{blockResults?blocks.hint:menu.kind==='reference'?'没有匹配的页面':
          /^\d+[x*×]/i.test(menu.query) ? '先写列数再写行数，如 /5x2。行列均为 1 至 10。' : '没有匹配的内容块'}</span>}</div>
      <div className="editor-palette-hint">
        <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>↵</kbd> 确认</span><span><kbd>Esc</kbd> 关闭</span>
        <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => {
          if (inlineMenu) dismissed.current = menu.start
          setMenu(null)
          props.onHelp()
        }}>帮助</button>
      </div>
    </div>}
    {floating && !menu && link===null && !readOnly && <div className="editor-float" role="toolbar" aria-label="选区格式" style={place(floating.x,floating.y,82,250)}>{formatTools(true)}</div>}
    {link!==null && editor && <div className="editor-shade"><form className="editor-move-modal" role="dialog" aria-label="编辑链接" onKeyDown={e=>{
      if (e.key==='Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); setLink(null); editor.view.focus() }
    }} onSubmit={e=>{
      e.preventDefault()
      const url=link.trim()
      if (url && !validHref(url)) {setNotice('请输入 http、https、邮件地址链接或内部章节链接。');return}
      const chain=editor.chain().focus().extendMarkRange('link')
      // A copied block URL from this instance remains portable when the
      // NAS address changes and can be indexed like a typed reference.
      const local = url.startsWith(location.origin + '/p/') ? url.slice(location.origin.length) : ''
      const href = validHref(local) ? local : url
      if (url) { if (editor.state.selection.empty && !editor.isActive('link')) chain.insertContent({type:'text',text:url,marks:[{type:'link',attrs:{href}}]}).run(); else chain.setLink({href}).run() }
      else chain.unsetLink().run()
      setLink(null)
    }}><h3>编辑链接</h3><label>链接地址<input autoFocus value={link} onChange={e=>setLink(e.target.value)} placeholder="https:// 或 /p/…#b-…"/></label>
      <div className="editor-modal-actions"><button type="button" onClick={()=>setLink(null)}>取消</button><button className="ws-primary">应用</button></div></form></div>}
  </div>
}

const Manuscript = memo(Editor)

export default memo(function EditorSession(props: Props) {
  const live = useLive(props.pageId, !!props.onRoom)
  const ready = !live || (live.ready && !live.lost)
  const extensions = useMemo(() => liveExtensions(manuscriptExtensions, live), [live?.extensions])
  return <RoomContext.Provider value={live}>
    <Manuscript {...props} ready={ready} extensions={extensions}/>
  </RoomContext.Provider>
})
