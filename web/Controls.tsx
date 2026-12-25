import { Icon } from './icons'
import mark from './mark.svg?inline'

export function Tool({ name, label, click, pressed, expanded, hint, disabled }: {
  name: string; label: string; click: () => void; pressed?: boolean
  expanded?: boolean; hint?: string; disabled?: boolean
}) {
  return (
    <button
      type="button"
      className="ws-icon"
      aria-label={label}
      disabled={disabled}
      aria-pressed={pressed}
      aria-expanded={expanded}
      title={hint || label}
      onMouseDown={(e) => {
        if (['tree', 'pin', 'outline', 'focus', 'search', 'more'].includes(name) && document.activeElement?.closest('.tiptap'))
          e.preventDefault()
      }}
      onClick={click}
    >
      <Icon name={name} />
    </button>
  )
}
export function Brand() {
  return (
    <span className="ws-brand">
      <img src={mark} alt="" width="30" height="30" />
      Thinkflow
    </span>
  )
}
