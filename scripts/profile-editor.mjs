// Playwright-only probe. Install in a disposable tab using
// await paragraph.evaluate(installEditorProfile), then read
// await page.evaluate(() => window.thinkflowProfile.read()).
// No application code, content, credentials or absolute timestamps are recorded.
export function installEditorProfile(paragraph) {
  const view = paragraph.closest('.tiptap').editor.view
  const host = view.dom
  const binding = view.state.plugins.find(p => p.key.startsWith('y-sync$'))?.getState(view.state)?.binding
  if (window.thinkflowProfile) throw Error('Only one probe per test tab')
  const samples = []
  const restore = []
  const now = () => performance.now()
  let active
  const start = (source) => {
    const row = { n: samples.length + 1, source, work: {}, plugins: {} }
    samples.push(row)
    const sample = { row, start: now() }
    active = sample
    requestAnimationFrame(() => {
      row.frame = now() - sample.start
      if (active === sample) active = undefined
      setTimeout(() => { row.after = now() - sample.start }, 0)
    })
  }
  const before = event => {
    if (event.target === host) start('input')
  }
  const input = event => {
    if (event.target === host && active) active.row.input = now() - active.start
  }
  window.addEventListener('beforeinput', before, true)
  window.addEventListener('input', input, true)
  // Wrap only this view and its plugins. Never modify the shared EditorState
  // prototype. Timings are inclusive, e.g. flush includes dispatch.
  function measure(target, name, key = name, plugin = false) {
    const original = target?.[name]
    if (typeof original !== 'function') return
    const own = Object.hasOwn(target, name)
    const wrapped = function (...args) {
      if (name === 'dispatch' && active && !active.dispatch) {
        active.dispatch = now()
        if (active.flush) active.row.work.beforeDispatch = active.dispatch - active.flush
        measure(view.state, 'applyTransaction')
      }
      if (name === 'flush' && active && !active.flush) active.flush = now()
      const row = active?.row
      if (!row) return original.apply(this, args)
      const t = now()
      try { return original.apply(this, args) }
      finally {
        const result = plugin ? row.plugins : row.work
        result[key] = (result[key] || 0) + now() - t
      }
    }
    target[name] = wrapped
    restore.push(() => {
      if (target[name] !== wrapped) return
      if (own) target[name] = original
      else delete target[name]
    })
  }
  measure(view.domObserver, 'flush')
  measure(view, 'dispatch')
  measure(view, 'updateState')
  measure(view, 'updatePluginViews')
  measure(view, 'scrollToSelection')
  measure(view.docView, 'update', 'docView')
  measure(binding, '_prosemirrorChanged', 'yWrite')
  if (binding) {
    const begin = tx => {
      if (!tx.local) start('peer')
    }
    const end = tx => {
      if (!tx.local && active?.row.source === 'peer') active.row.work.yRead = now() - active.start
    }
    binding.doc.on('beforeTransaction', begin)
    binding.doc.on('afterTransaction', end)
    restore.push(() => {
      binding.doc.off('beforeTransaction', begin)
      binding.doc.off('afterTransaction', end)
    })
  }
  const names = []
  for (const p of view.state.plugins) {
    if (p.spec.view) names.push(p.key)
    measure(p.spec, 'appendTransaction', p.key + '.append', true)
  }
  // PM binds the state.apply functions to its configuration at init.
  for (const field of view.state.config.fields) measure(field, 'apply', field.name + '.apply', true)
  view.pluginViews.forEach((p, i) => measure(p, 'update', (names[i] ?? i) + '.view', true))
  window.thinkflowProfile = {
    read: () => samples,
    stop() {
      window.removeEventListener('beforeinput', before, true)
      window.removeEventListener('input', input, true)
      restore.reverse().forEach(f => f())
      delete window.thinkflowProfile
    },
  }
}
