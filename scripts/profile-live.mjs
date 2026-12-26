// One disposable room, two browser contexts, one update at a time. Match
// the sequence numbers against TF_PROFILE in a fresh collaboration log.
// See docs/live-profiling.md. Do not use this on an existing workspace.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { installEditorProfile } from './profile-editor.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(process.env.THINKFLOW_PROFILE_DISPOSABLE === '1' && username && password && baseURL)
const count = 5000, keys = 12
const seed = '云端笔记与长文编辑器'
const middle = page => page.locator('.tiptap[contenteditable=true]').first().locator(':scope > p').nth(count / 2)
const saved = page => page.locator('.live-bar[data-saved=true]').waitFor()
async function json(request) {
  const response = await request
  assert(response.ok(), 'Unexpected HTTP status ' + response.status())
  return response.json()
}

// The two contexts share Chromium's time origin reference. Never subtract
// a server timestamp from a browser timestamp.
function observe(block) {
  const now = () => performance.timeOrigin + performance.now()
  const root = block.closest('.tiptap'), id = block.dataset.id
  const bar = document.querySelector('.live-bar')
  const probe = window.inputProbe = { length: block.textContent.length }
  window.addEventListener('beforeinput', event => {
    if (root.contains(event.target)) {
      probe.start = now()
      probe.ack = probe.dirty = 0
    }
  }, true)
  new MutationObserver(() => {
    const current = block.isConnected ? block : root.querySelector('[data-id="' + id + '"]')
    if (current && current.textContent.length > probe.length) {
      probe.length = current.textContent.length
      probe.changed = now()
    }
  }).observe(root, {subtree:true, characterData:true, childList:true})
  new MutationObserver(() => {
    if (bar.dataset.saved === 'false') probe.dirty = now()
    else if (probe.dirty && bar.dataset.saved === 'true') probe.ack = now()
  }).observe(bar, {attributes:true, attributeFilter:['data-saved']})
}

function observeFrames() {
  // Hocuspocus room string followed by MessageType.Sync and Yjs messageSyncUpdate.
  const update = data => {
    const bytes = new Uint8Array(data)
    let length = 0, mul = 1, i = 0, b
    do {
      b = bytes[i++]
      length += (b & 127) * mul
      mul *= 128
    } while (b > 127)
    return bytes[i+length] === 0 && bytes[i+length+1] === 2
  }
  const stamp = key => {
    if (window.inputProbe) window.inputProbe[key] = performance.timeOrigin + performance.now()
  }
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function(data) {
    if (update(data)) stamp('sent')
    return send.call(this,data)
  }
  window.WebSocket = new Proxy(WebSocket, {construct(target,args) {
    const ws = new target(...args)
    ws.addEventListener('message', e => { if (update(e.data)) stamp('received') }, true)
    return ws
  }})
}

const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH})
try {
  const settings = {baseURL, viewport:{width:1440,height:950}, serviceWorkers:'block', locale:'zh-CN'}
  const owner = await browser.newContext(settings), guest = await browser.newContext(settings)
  await json(owner.request.post('/api/login',{data:{username,password}}))
  const content = Array.from({length:count}, () => ({type:'paragraph',content:[{type:'text',text:seed}]}))
  const {id} = await json(owner.request.post('/api/pages',{data:{title:'协作分段计时',doc:{type:'doc',content}}}))
  const path = '/api/pages/' + id
  const {token} = await json(owner.request.put(path+'/share',{data:{mode:'write'}}))
  const a = await owner.newPage(), b = await guest.newPage()
  for (const page of [a,b]) await page.addInitScript(observeFrames)
  await a.goto('/p/'+id)
  await saved(a)
  await b.goto('/share#'+token)
  for (const page of [a,b]) {
    await saved(page)
    await page.locator('.live-bar').getByText('2 人在线').waitFor()
    assert.equal(await middle(page).textContent(),seed)
    await middle(page).evaluate(installEditorProfile)
    await middle(page).evaluate(observe)
  }
  assert.equal((await guest.cookies()).length,0)
  let seq = 0, expected = seed
  const results = []
  for (const [from,to,char] of [[a,b,'甲'],[b,a,'乙']]) {
    await from.bringToFront()
    await middle(from).click()
    await from.keyboard.press('End')
    await from.waitForTimeout(400)
    for (let i=0; i<keys; i++) {
      expected += char
      await from.keyboard.insertText(char)
      await Promise.all([from.waitForFunction(n => {
        const p = window.inputProbe
        return p.length === n && p.dirty >= p.start && p.ack >= p.dirty
      },expected.length), to.waitForFunction(n => window.inputProbe.length === n,expected.length)])
      // The sender can also receive a Yjs echo. Match the local input and
      // the remote transaction that actually dispatched a document change.
      const read = (page,source) => page.evaluate(source => {
        const matches = window.thinkflowProfile.read().filter(s => s.source === source && s.work.dispatch != null)
        return {...window.inputProbe, editor:matches.at(-1), count:matches.length}
      },source)
      const [sender,peer] = await Promise.all([read(from,'input'),read(to,'peer')])
      assert.equal(sender.count,i+1)
      assert.equal(peer.count,i+1)
      const {start,sent,ack} = sender
      assert(sent >= start && peer.received >= sent-0.5 && peer.changed >= peer.received-0.5 && ack >= start)
      assert.equal(sender.editor.source,'input')
      assert.equal(peer.editor.source,'peer')
      results.push({seq:++seq, send:sent-start, relay:peer.received-sent, apply:peer.changed-peer.received,
        visible:peer.changed-start, ack:ack-start, sender:sender.editor, peer:peer.editor})
    }
  }
  const snapshot = await json(owner.request.get(path))
  assert.equal(snapshot.doc.content.length,count)
  assert.equal(snapshot.doc.content[count/2].content.map(node => node.text).join(''),expected)
  for (const page of [a,b]) assert.equal(await middle(page).textContent(),expected)
  console.log(JSON.stringify(results,(_,v)=>typeof v==='number'?Math.round(v*1000)/1000:v))
} finally {
  await browser.close()
}
