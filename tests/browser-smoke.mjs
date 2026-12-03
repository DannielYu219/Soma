// Isolated integration test against the current built desktop UI and local model fixture.
// Screenshots from this test are browser diagnostics, not native-window acceptance.
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createApp } from '../server/app.ts'
import { loadConfig } from '../server/config.ts'
import { StateStore } from '../server/state.ts'
import { auditShapes, auditMenuPaint } from './shape-audit.mjs'

const directory = await mkdtemp(`${tmpdir()}/soma-recovery-ui-`)
const payloads = []
let conflictDocument
let releaseSecond
let secondWaiting = false
const upstream = http.createServer((req, res) => {
  if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'recovery-test' }, { id: 'second-test' }] })); return }
  let raw = ''
  req.on('data', chunk => raw += chunk)
  req.on('end', async () => {
    const body = JSON.parse(raw)
    payloads.push(body)
    res.setHeader('content-type', 'text/event-stream')
    const delta = value => res.write(`data: ${JSON.stringify({ choices: [{ delta: value }] })}\n\n`)
    const user = body.messages.filter(message => message.role === 'user').at(-1)?.content || ''
    if (user.includes('CONFLICT_RESUME') && conflictDocument) {
      const results = body.messages.filter(message => message.role === 'tool')
      if (!results.some(message => message.tool_call_id === 'edit-1')) {
        await new Promise(resolve => setTimeout(resolve, 350))
        delta({ tool_calls: [{ index: 0, id: 'edit-1', type: 'function', function: { name: 'update_creator', arguments: JSON.stringify({ document: { ...conflictDocument, revision: conflictDocument.revision + 1, chapters: conflictDocument.chapters.map(chapter => ({ ...chapter, text: 'AI 第一次建议' })) } }) } }] })
      } else if (!results.some(message => message.tool_call_id === 'edit-2')) {
        secondWaiting = true
        await new Promise(resolve => { releaseSecond = resolve })
        delta({ tool_calls: [{ index: 0, id: 'edit-2', type: 'function', function: { name: 'update_creator', arguments: JSON.stringify({ document: { ...conflictDocument, revision: conflictDocument.revision + 2, chapters: conflictDocument.chapters.map(chapter => ({ ...chapter, text: 'AI 第二次建议' })) } }) } }] })
      } else delta({ content: '两次建议已提供。' })
    } else {
      delta({ reasoning_content: '核对本次测试请求。' })
      delta({ content: '这是确定性的测试回应。' })
    }
    res.end('data: [DONE]\n\n')
  })
})
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
const settings = { provider: 'openai-compatible', baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, model: 'recovery-test', apiKey: 'isolated-test-key', models: { updatedAt: Date.now(), items: [{ id: 'recovery-test', name: 'recovery-test' }, { id: 'second-test', name: 'second-test' }] }, search: { enabled: false, model: '' } }
const store = new StateStore(directory)
await store.put('soma-service-profiles', { version: 1, activeId: 'test', profiles: [{ id: 'test', name: '隔离测试服务', settings }] })
await store.put('soma-service-settings', settings)
const app = createApp(loadConfig({}), directory)
await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
const targetUrl = `http://127.0.0.1:${app.address().port}/`
const profile = await mkdtemp(`${tmpdir()}/soma-recovery-chrome-`)
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, targetUrl], { stdio: ['ignore', 'ignore', 'pipe'] })
let socket
try {
  const endpoint = await new Promise((resolve, reject) => {
    let output = ''
    const timeout = setTimeout(() => reject(new Error('Chrome startup timeout')), 15000)
    chrome.stderr.on('data', chunk => { output += chunk; const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) { clearTimeout(timeout); resolve(match[1]) } })
    chrome.once('error', reject)
  })
  let target
  for (let attempt = 0; attempt < 50 && !target; attempt++) {
    target = (await (await fetch(`http://${new URL(endpoint).host}/json`)).json()).find(tab => tab.url.startsWith(targetUrl))
    if (!target) await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(target)
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }))
  const pending = new Map()
  const errors = []
  let id = 0
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text)
    const entry = pending.get(message.id)
    if (entry) { pending.delete(message.id); message.error ? entry.reject(message.error) : entry.resolve(message.result) }
  })
  const cdp = (method, params = {}) => new Promise((resolve, reject) => { pending.set(++id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })) })
  const evaluate = async expression => {
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
    return result.result.value
  }
  const wait = async expression => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      if (await evaluate(`Boolean(${expression})`)) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(`Timeout: ${expression}; ${await evaluate('document.body.innerText.slice(0,1500)')}`)
  }
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
  const clickText = (selector, text) => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(element => (element.querySelector('span')?.textContent ?? element.textContent).trim() === ${JSON.stringify(text)}).click()`)
  const fill = (selector, value) => evaluate(`(() => { const element=document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set.call(element, ${JSON.stringify(value)}); element.dispatchEvent(new Event('input',{bubbles:true})); })()`)
  const send = async text => { const count = await evaluate('document.querySelectorAll(".message.user").length'); await fill('#message-input', text); await click('[aria-label="发送"]'); await wait(`document.querySelectorAll('.message.user').length === ${count + 1} && !document.querySelector('.presence') && Array.from(document.querySelectorAll('.assistant-message')).at(-1)?.textContent.includes('测试回应')`); await wait('!JSON.parse(localStorage.getItem("soma-conversations"))[0]?.pendingRun') }
  const tools = async text => { await click('.composer-tools-button'); await wait('document.querySelector(".composer-panel")'); await clickText('.composer-option', text) }
  const current = () => evaluate('JSON.parse(localStorage.getItem("soma-conversations") || "[]").find(item => item.id === JSON.parse(localStorage.getItem("soma-active-conversation")))')
  await cdp('Runtime.enable')
  await cdp('Page.enable')
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
  await wait('document.querySelector("#message-input")')

  // Exercise the actual mounted controls and SVG paint, without injecting a fake bubble.
  const capsule = selector => evaluate(`(() => { const element=document.querySelector(${JSON.stringify(selector)}); const shape=element.querySelector('.capsule-shape-fill'); const svg=shape.ownerSVGElement; const width=svg.viewBox.baseVal.width,height=svg.viewBox.baseVal.height,r=height/2; let mismatches=0; for(let x=.5;x<width;x+=2)for(let y=.5;y<height;y+=2){const center=Math.max(r,Math.min(width-r,x)); const expected=(x-center)**2+(y-r)**2 <= r*r; if(shape.isPointInFill(new DOMPoint(x,y))!==expected)mismatches++} return {width,height,mismatches}; })()`)
  assert.equal((await capsule('.composer')).mismatches, 0)
  assert.equal(await evaluate('document.querySelector(".composer-tools-button").offsetWidth === document.querySelector(".composer-tools-button").offsetHeight'), true)
  await send('胶囊几何')
  assert.equal((await capsule('.user-message.single-line')).mismatches, 0)
  await auditShapes({ evaluate, click, fill, wait, cdp })

  await evaluate(`window.modeChanges=0; window.modeObserver=new MutationObserver(()=>window.modeChanges++); window.modeObserver.observe(document.querySelector('.composer'),{attributes:true,attributeFilter:['class']}); document.querySelector('#message-input').focus()`)
  for (let index = 0; index < 220; index++) { await cdp('Input.insertText', { text: 'i' }); if (await evaluate('document.querySelector(".composer").classList.contains("multiline")')) break }
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(await evaluate('document.querySelector(".composer").classList.contains("multiline")'), true)
  assert.equal(await evaluate('window.modeChanges'), 1, 'wrap must not oscillate')
  await evaluate('window.modeObserver.disconnect()')
  await fill('#message-input', '')
  await wait('!document.querySelector(".composer.multiline")')
  await fill('#message-input', '换行测试'.repeat(18))
  await cdp('Emulation.setDeviceMetricsOverride', { width: 800, height: 600, deviceScaleFactor: 1, mobile: false })
  await wait('document.querySelector(".composer.multiline")')
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
  await fill('#message-input', '')

  await click('.composer-model'); await wait('document.querySelector(".reasoning-slider")')
  await evaluate(`const input=document.querySelector('.reasoning-slider'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'3'); input.dispatchEvent(new Event('input',{bubbles:true}));`)
  await clickText('.composer-model-list button', 'second-test')
  await cdp('Page.reload'); await wait('document.querySelector(".composer-model")?.textContent.includes("second-test")')
  assert.equal(await evaluate('JSON.parse(localStorage.getItem("soma-service-settings")).reasoningEffort'), 'high')

  // A first project is reachable; shared notes have working create/edit/delete controls.
  await click('.history-trigger'); await wait('document.querySelector(".history-project-actions")')
  await clickText('.history-project-actions button', '新项目')
  await wait('document.querySelector(".project-settings-view")')
  await click('[aria-label="当前对话所属项目"]'); await wait('document.querySelector(".model-select-surface .surface-paint")')
  console.log('PROJECT_MENU_AUDIT', JSON.stringify(await auditMenuPaint(evaluate, '.model-select-surface', 25)))
  await click('.model-select-item[data-selected]'); await wait('document.querySelector(".project-settings-view .model-select-trigger").getAttribute("aria-expanded") === "false"')
  await wait('(() => { const popup = document.querySelector(".model-select-popup"); if (!popup) return true; const style = getComputedStyle(popup); return popup.hidden || Boolean(popup.closest("[inert]")) || style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none"; })()')
  await fill('[aria-label="项目名称"]', '项目甲')
  await fill('[aria-label="新信息标题"]', '甲设定')
  await fill('[aria-label="新信息内容"]', 'PROJECT_A_CONTEXT')
  await click('.project-shared-settings form button')
  await wait('document.querySelector(".project-shared-item")')
  await fill('.project-shared-item textarea', 'PROJECT_A_EDITED')
  await click('.back-button'); await wait('document.querySelector("#message-input")')
  await send('甲项目问题')
  assert.ok(payloads.at(-1).messages.filter(message => message.role === 'user').at(-1).content.includes('PROJECT_A_EDITED'))
  const firstConversation = (await current()).id
  await tools('新对话'); await wait('document.querySelectorAll(".message").length === 0')
  await tools('项目与共享信息'); await wait('document.querySelector(".project-settings-view")')
  await clickText('.project-settings-view > .onboarding-scroll .onboarding-fetch', '新项目')
  await fill('[aria-label="项目名称"]', '项目乙')
  await fill('[aria-label="新信息内容"]', 'PROJECT_B_CONTEXT')
  await click('.project-shared-settings form button')
  await click('.back-button'); await wait('document.querySelector("#message-input")')
  await send('乙项目问题')
  const secondConversation = (await current()).id
  const secondProject = (await current()).projectId
  await click('.history-trigger'); await wait('document.querySelector(".history-projects")')
  await clickText('.history-project', '项目甲')
  assert.equal(await evaluate('document.querySelectorAll(".history-entry").length'), 1)
  assert.equal((await current()).projectId, secondProject, 'filtering must not move the active conversation')
  await click('.history-entry'); await wait(`JSON.parse(localStorage.getItem('soma-active-conversation')) === ${JSON.stringify(firstConversation)}`)
  assert.notEqual((await current()).id, secondConversation)
  await click('.memory-access'); await wait('document.querySelector(".memory-list li button")')
  const count = await evaluate('document.querySelectorAll(".memory-list li").length')
  await click('.memory-list li button'); await click('.memory-forget')
  await wait(`document.querySelectorAll('.memory-list li').length === ${count - 1}`)
  await clickText('.project-actions button', '恢复隐藏的节点')
  await wait(`document.querySelectorAll('.memory-list li').length === ${count}`)
  await click('.back-button'); await wait('document.querySelector("#message-input")')
  await tools('项目与共享信息'); await wait('document.querySelector(".project-shared-item")')
  await click('.project-shared-item .message-action')
  await wait('document.querySelectorAll(".project-shared-item").length === 0')
  await click('.back-button'); await wait('document.querySelector("#message-input")')

  await tools('Creator Mode'); await wait('document.querySelector(".creator-page-text")')
  for (const [label, selector] of [['导出作品', '.creator-export-surface'], ['修改日志', '.creator-journal-surface']]) {
    await click(`[aria-label="${label}"]`); await wait(`document.querySelector('${selector} > .surface-paint')`)
    console.log('CREATOR_MENU_AUDIT', label, JSON.stringify(await auditMenuPaint(evaluate, selector, 25)))
    await click(`[aria-label="${label}"]`); await wait(`!document.querySelector('${selector}')`)
  }
  await fill('.creator-page-text', '长稿'.repeat(30_000))
  await send('长稿第一轮讨论')
  await send('长稿第二轮讨论')
  assert.equal(await evaluate('document.querySelector(".creator-page-text").value.length'), 60_000)
  const longRequest = payloads.at(-1).messages.filter(message => message.role === 'user')
  assert.equal(longRequest.filter(message => message.content.includes('长稿长稿长稿')).length, 1, 'only the current manuscript belongs in the request')
  await fill('.creator-page-text', '冲突测试初稿')
  await wait('JSON.parse(localStorage.getItem("soma-conversations"))[0].creator.chapters[0].text === "冲突测试初稿"')
  conflictDocument = (await current()).creator
  await fill('#message-input', 'CONFLICT_RESUME')
  await click('[aria-label="发送"]')
  await fill('.creator-page-text', '必须保留的手工修改')
  await wait('document.querySelector(".creator-conflict")')
  assert.equal(secondWaiting, true)
  await cdp('Page.reload'); await wait('document.querySelector(".creator-conflict")')
  releaseSecond()
  await wait('!document.querySelector(".presence")')
  assert.equal(await evaluate('document.querySelector(".creator-page-text").value'), '必须保留的手工修改')
  assert.equal((await current()).pendingCreator.chapters[0].text, 'AI 第二次建议')
  await click('[aria-label="撤回最近一条消息"]')
  await wait('!document.querySelector(".creator-conflict") && document.querySelector("#message-input").value === "CONFLICT_RESUME"')
  assert.equal((await current()).pendingCreator, null)
  await cdp('Page.reload'); await wait('document.querySelector(".creator-page-text")')
  assert.equal(await evaluate('document.querySelector(".creator-page-text").value'), '必须保留的手工修改')
  assert.equal(await evaluate('document.querySelector("#message-input").value'), 'CONFLICT_RESUME')
  assert.deepEqual(errors, [])
  await mkdir(new URL('../artifacts/', import.meta.url), { recursive: true })
  const screenshot = await cdp('Page.captureScreenshot', { format: 'png' })
  await writeFile(new URL('../artifacts/recovery-browser-current.png', import.meta.url), Buffer.from(screenshot.data, 'base64'))
  console.log('PASS: current UI capsule geometry, wrap stability and resize, model persistence, projects/shared notes, history filters, memory hide/restore, two long-manuscript turns, conflict after reload, undo and durable draft')
} finally {
  releaseSecond?.()
  socket?.close()
  chrome.kill('SIGTERM')
  app.closeAllConnections(); upstream.closeAllConnections()
  await new Promise(resolve => app.close(resolve)); await new Promise(resolve => upstream.close(resolve))
}
