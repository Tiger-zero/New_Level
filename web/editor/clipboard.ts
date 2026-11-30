import { DOMParser, Slice } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { uuid } from '../data'
import { hostedImage } from './schema'

export interface PasteFile {
  file: File
  placeholder: string
  alt: string
  compareId?: string
}

function embeddedImage(src: string): File | undefined {
  const match = /^data:(image\/(?:png|jpeg|gif|webp|avif));base64,([\s\S]+)$/i.exec(src)
  if (!match) return
  try {
    const bytes = Uint8Array.from(atob(match[2]), char => char.charCodeAt(0))
    return new File([bytes], 'image.' + match[1].slice(6), {type: match[1]})
  } catch { return }
}

// ClipboardItem MIME types describe alternative representations of a single paste.
// HTML gives the reading order. Use a file in an image's slot when the HTML
// doesn't reference a usable local asset; append files with no corresponding slot.
export function pasteMedia(view: EditorView, event: ClipboardEvent,
  queue: (files: PasteFile[]) => void, notify: (message: string) => void): boolean {
  const data = event.clipboardData
  if (!data || !view.editable) return false
  const files = Array.from(data.files)
  const html = data.getData('text/html')
  const plain = data.getData('text/plain')
  if (!files.length && !/<img\b/i.test(html)) return false
  if (view.state.selection.$from.parent.type.spec.code && plain) return false

  const template = document.createElement('template')
  template.innerHTML = html
  const root = template.content
  if (root.querySelector('[data-pm-slice]')) return false // preserve native cut/copy semantics
  const pending: PasteFile[] = []
  function placeholder(file: File, alt: string, compareId?: string) {
    const id = uuid()
    const el = document.createElement('p')
    el.dataset.id = id
    el.textContent = '待上传：' + (alt || file.name)
    pending.push({file, placeholder: id, alt: alt || file.name, compareId})
    return el
  }

  for (const el of root.querySelectorAll('[data-id]')) el.removeAttribute('data-id')
  for (const el of root.querySelectorAll('style,script,head')) el.remove()
  const hasText = !!root.textContent?.trim()
  const representedImages: string[] = []
  let unavailable = 0
  for (const img of root.querySelectorAll('img')) {
    const src = img.getAttribute('src') || ''
    const alt = img.getAttribute('alt') || ''
    if (hostedImage(src)) {
      img.dataset.id = uuid()
      representedImages.push(img.dataset.id)
      continue
    }
    let file = embeddedImage(src)
    const hasEmbeddedFile = !!file
    if (!file) {
      const index = files.findIndex(item => item.type.startsWith('image/'))
      if (index >= 0) file = files.splice(index, 1)[0]
    }
    if (file) {
      const marker = placeholder(file, alt)
      if (hasEmbeddedFile) representedImages.push(marker.dataset.id!)
      img.replaceWith(marker)
    }
    else {
      unavailable++
      const label = document.createElement('span')
      label.textContent = '[外部图片：' + (alt || '查看原图') + ']'
      if (/^https?:\/\//i.test(src)) {
        const link = document.createElement('a')
        link.href = src
        link.append(label)
        img.replaceWith(link)
      } else img.replaceWith(label)
    }
  }
  if (!hasText && plain) {
    for (const line of plain.split(/\r\n?|\n/)) {
      const p = document.createElement('p')
      p.textContent = line
      root.append(p)
    }
  }
  for (const file of files) {
    root.append(placeholder(file, file.name, file.type.startsWith('image/') ? representedImages.shift() : undefined))
  }

  // A closed slice retains explicit block types (notably a leading heading pasted
  // at the end of a paragraph). Parse the document with the editor's own schema.
  const fragment = DOMParser.fromSchema(view.state.schema).parse(root).content
  if (!fragment.size || !root.childNodes.length) return false
  const tr = view.state.tr.replaceSelection(new Slice(fragment, 0, 0))
  view.dispatch(tr.setMeta('paste', true).setMeta('uiEvent', 'paste').scrollIntoView())
  if (pending.length) queue(pending)
  if (unavailable) notify('有 ' + unavailable + ' 张外部图片缺少可粘贴的文件，已在原位置标出。')
  return true
}

// PNG animation control precedes the first IDAT. Limit inspection to 64 KiB;
// large ancillary headers or images fall back to preserving both files.
async function comparablePng(blob: Blob) {
  const bytes = new DataView(await blob.slice(0,65536).arrayBuffer())
  if (bytes.byteLength < 33 || bytes.getUint32(0) !== 0x89504e47 || bytes.getUint32(4) !== 0x0d0a1a0a) return false
  const width = bytes.getUint32(16), height = bytes.getUint32(20)
  if (width * height > 4_000_000) return false
  for (let pos=8; pos+8<=bytes.byteLength; pos+=12+bytes.getUint32(pos)) {
    const kind = bytes.getUint32(pos+4)
    if (kind === 0x6163544c) return false // acTL
    if (kind === 0x49444154) return true // IDAT
  }
  return false
}

// Chromium re-encodes clipboard PNGs. Compare decoded pixels only for bounded
// PNGs; when the images cannot be compared, keep the separate file.
export async function samePicture(file: File, src: string): Promise<boolean> {
  if (!hostedImage(src) || file.type !== 'image/png') return false
  let first: ImageBitmap | undefined, second: ImageBitmap | undefined
  try {
    const response = await fetch(src, {credentials:'same-origin', signal:AbortSignal.timeout(5000)})
    if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'image/png') return false
    const original = await response.blob()
    if (!await comparablePng(file) || !await comparablePng(original)) return false
    first = await createImageBitmap(file)
    second = await createImageBitmap(original)
    const {width,height} = first
    if (width !== second.width || height !== second.height || width * height > 4_000_000) return false
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d', {willReadFrequently:true})
    if (!ctx) return false
    function pixels(bitmap: ImageBitmap) {
      ctx!.clearRect(0,0,width,height)
      ctx!.drawImage(bitmap,0,0)
      return ctx!.getImageData(0,0,width,height).data
    }
    const a = pixels(first), b = pixels(second)
    return a.every((value,index)=>value === b[index])
  } catch { return false }
  finally { first?.close(); second?.close() }
}
