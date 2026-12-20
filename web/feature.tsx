import { useEffect, useState, type ComponentType, type ReactNode } from 'react'

type FeatureModule<P> = { default: ComponentType<P> }

// Show the feature as soon as it resolves. Nested Suspense boundaries otherwise
// throttle successive reveals of the workspace and editor on a direct page link.
export function feature<P extends object>(
  name: string,
  load: () => Promise<FeatureModule<P>>,
  fallback: ReactNode = <p role="status">正在加载{name}…</p>,
) {
  let loaded: FeatureModule<P> | undefined
  let pending: Promise<FeatureModule<P>> | undefined
  // A deployment can retire a chunk. Never reload over unsaved edits.
  function Failed() {
    return (
      <div className="ws-loading" role="alert">
        <p>{name}未能加载。请检查网络，确认草稿已保存后刷新。</p>
        <button className="ws-primary" onClick={() => location.reload()}>刷新页面</button>
      </div>
    )
  }
  async function preload() {
    pending ??= load().catch(() => ({ default: Failed }))
    loaded = await pending
    return loaded
  }
  function Feature(props: P) {
    const [module, setModule] = useState(loaded)
    useEffect(() => {
      if (!module) void preload().then(setModule)
    }, [module])
    return module ? <module.default {...props} /> : fallback
  }
  return Object.assign(Feature, { preload })
}
