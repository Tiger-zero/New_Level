import { Suspense, useEffect, useRef, type ReactNode } from 'react'
import { Tool } from './Controls'
import type { Page } from './data'

export type Modal = {
  type:
    | 'help'
    | 'share'
    | 'new'
    | 'rename'
    | 'move'
    | 'delete'
    | 'trash'
    | 'search'
    | 'graph'
    | 'history'
    | 'retention'
    | 'backups'
    | 'daily'
    | 'tasks'
    | 'compare'
    | 'recover'
    | 'settings'
    | 'logout'
    | 'exchange'
  page?: Page
  parentId?: string
  query?: string
  blockId?: string
  discussion?: boolean
}

export default function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = ref.current!
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className="ws-dialog"
      aria-label={title}
      onCancel={(e) => {
        e.stopPropagation()
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === ref.current) close()
      }}
    >
      <section>
        <header>
          <h2>{title}</h2>
          <Tool name="close" label="关闭" click={close} />
        </header>
        <Suspense fallback={<p role="status">正在加载{title}…</p>}>{children}</Suspense>
      </section>
    </dialog>
  )
}
