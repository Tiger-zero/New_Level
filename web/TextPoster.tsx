import { useLayoutEffect, useRef, useState } from 'react'
import Dialog from './Dialog'
import { fitPosterText } from './posterLayout'
import './text-poster.css'

const themes = [
  { name: '暖纸', paper: '#fcf5e9', ink: '#462d26', accent: '#c4623e', sun: '#f9b765', far: '#efc29f', near: '#b9664a' },
  { name: '青苔', paper: '#eaf2e8', ink: '#193b32', accent: '#407b68', sun: '#eac87f', far: '#99c2aa', near: '#3d7367' },
  { name: '暮蓝', paper: '#192840', ink: '#fff6e5', accent: '#9cc4df', sun: '#ffddab', far: '#395274', near: '#263e61' },
]
const formats = [
  { ratio: '4:5', width: 1080, height: 1350 },
  { ratio: '1:1', width: 1080, height: 1080 },
  { ratio: '16:9', width: 1440, height: 810 },
]
type Theme = typeof themes[number]

function paint(canvas: HTMLCanvasElement, text: string, title: string, theme: Theme) {
  const { width, height } = canvas
  const ctx = canvas.getContext('2d')
  if (!ctx) return '当前浏览器无法生成预览，请换用支持画布的浏览器。'
  if (!text.trim()) return '请选择有文字的内容。'
  const margin = Math.round(width * .09)
  const measureAt = (size: number) => {
    ctx.font = `500 ${size}px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`
    return (line: string) => ctx.measureText(line).width
  }
  const caption = title && fitPosterText(title, width - margin * 2 - 80, 106, [34, 30, 26], measureAt)
  if (title && !caption) return '页面标题过长，请取消「显示页面标题」。'
  const footer = caption ? caption.lines.length * caption.spacing + 38 : 0
  const body = fitPosterText(text, width - margin * 2, height * .65 - footer,
    [80, 72, 64, 56, 48, 42, 36, 32], measureAt)
  if (!body) return '文字无法完整放下，请尝试竖版或选择较短的内容。'

  ctx.fillStyle = theme.paper
  ctx.fillRect(0, 0, width, height)
  // Draw the landscape below the reserved text area.
  ctx.fillStyle = theme.sun
  ctx.beginPath()
  ctx.arc(width * .78, height * .89, height * .074, 0, 2 * Math.PI)
  ctx.fill()
  ctx.save()
  ctx.scale(width, height)
  ctx.fillStyle = theme.far
  ctx.beginPath()
  ctx.moveTo(0, .85)
  ctx.bezierCurveTo(.25, .84, .34, 1, .62, .93)
  ctx.bezierCurveTo(.82, .88, .92, .92, 1, .94)
  ctx.lineTo(1, 1)
  ctx.lineTo(0, 1)
  ctx.fill()
  ctx.fillStyle = theme.near
  ctx.beginPath()
  ctx.moveTo(0, .93)
  ctx.bezierCurveTo(.44, .82, .6, 1.1, 1, .87)
  ctx.lineTo(1, 1)
  ctx.lineTo(0, 1)
  ctx.fill()
  ctx.restore()

  let y = (height * .93 - body.lines.length * body.spacing - footer) / 2
  ctx.fillStyle = theme.accent
  for (const x of [margin, margin + 44]) {
    ctx.beginPath()
    ctx.moveTo(x, y - 29)
    ctx.quadraticCurveTo(x, y - 75, x + 34, y - 81)
    ctx.lineTo(x + 34, y - 65)
    ctx.quadraticCurveTo(x + 20, y - 59, x + 20, y - 54)
    ctx.lineTo(x + 32, y - 54)
    ctx.lineTo(x + 32, y - 29)
    ctx.fill()
  }
  ctx.textBaseline = 'middle'
  ctx.fillStyle = theme.ink
  measureAt(body.size)
  for (const line of body.lines) {
    ctx.fillText(line, margin, y + body.spacing / 2)
    y += body.spacing
  }
  if (caption) {
    y += 38 + caption.spacing / 2
    ctx.fillStyle = theme.accent
    ctx.fillRect(margin, y - 2, 52, 4)
    measureAt(caption.size)
    for (const line of caption.lines) {
      ctx.fillText(line, margin + 80, y)
      y += caption.spacing
    }
  }
  return ''
}

export default function TextPoster({ text, title, close }: { text: string; title: string; close: () => void }) {
  const preview = useRef<HTMLCanvasElement>(null)
  const [theme, setTheme] = useState(themes[0])
  const [format, setFormat] = useState(formats[0])
  const [showTitle, setShowTitle] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)

  useLayoutEffect(() => {
    setSaveError(false)
    try {
      setError(paint(preview.current!, text, showTitle ? title.trim() : '', theme))
    } catch {
      setError('海报生成失败，请使用新版浏览器重试。')
    }
  }, [text, title, showTitle, theme, format])

  async function save() {
    const canvas = preview.current
    if (!canvas || saving || error) return
    setSaving(true)
    setSaveError(false)
    try {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      if (!blob) throw new Error()
      if (canvas !== preview.current) return
      const link = document.createElement('a')
      const url = URL.createObjectURL(blob)
      setTimeout(() => URL.revokeObjectURL(url), 30000)
      link.href = url
      link.download = '文字海报.png'
      link.click()
    } catch {
      setSaveError(true)
    } finally {
      setSaving(false)
    }
  }

  return <Dialog title="生成文字海报" close={close}>
    <div className="tf-poster">
      <div className="tf-poster-stage">
        <canvas ref={preview} width={format.width} height={format.height} hidden={!!error}
          role="img" aria-label="文字海报预览" />
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="tf-poster-options">
        <fieldset disabled={saving}>
          <legend>主题</legend>
          {themes.map(t => <button key={t.name} type="button" aria-pressed={theme === t} onClick={() => setTheme(t)}>
            <span aria-hidden="true" style={{ background: `radial-gradient(circle at 70% 54%, ${t.sun} 16%, transparent 18%), ${t.paper}`, color: t.near }} />
            {t.name}
          </button>)}
        </fieldset>
        <fieldset disabled={saving}>
          <legend>画幅比例</legend>
          {formats.map(f => <button key={f.ratio} type="button" aria-pressed={format === f}
            onClick={() => setFormat(f)}>{f.ratio}</button>)}
        </fieldset>
        <label>
          <input type="checkbox" checked={showTitle} disabled={!title.trim() || saving}
            onChange={e => setShowTitle(e.target.checked)} />
          显示页面标题
        </label>
        <div className="tf-poster-save">
          <button type="button" className="ws-primary" disabled={saving || !!error} onClick={save}>
            {saving ? '正在生成…' : '保存 PNG'}
          </button>
          <small aria-live="polite">{format.width} × {format.height} 像素 · 仅在本机生成</small>
          {saveError && <p role="alert">无法保存图片，请重试。</p>}
        </div>
      </div>
    </div>
  </Dialog>
}
