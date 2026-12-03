import test from 'node:test'
import assert from 'node:assert/strict'
import { requestMessages, withoutHistoricalCreator } from '../src/lib/requestMessages.ts'
import { prepareRequestContent } from '../src/lib/requestContext.ts'
import type { ConversationMessage } from '../src/lib/conversation.ts'

const document = { title: '长作品', activeChapterId: 'one', chapters: [{ id: 'one', title: '第一章', text: '稿'.repeat(60_000) }], revision: 1 }

test('long creator conversations retain historical questions without repeating old manuscript snapshots', () => {
  const previous = prepareRequestContent('帮我讨论人物', document)
  assert.ok(previous.length > 60_000)
  const latest = prepareRequestContent('接着讨论情节', { ...document, revision: 2 })
  const messages = requestMessages([{ role: 'user', content: previous }, { role: 'assistant', content: '先讨论人物动机。' }, { role: 'user', content: latest }])
  assert.equal(messages.length, 3)
  assert.ok(messages.reduce((sum, message) => sum + message.content.length, 0) < 1000)
  assert.ok(messages[0].content.includes('帮我讨论人物'))
  assert.ok(messages[2].content.includes('接着讨论情节'))
  assert.equal(withoutHistoricalCreator('普通用户文字'), '普通用户文字')
})

test('a long conversation sends complete recent turns and leaves the saved history intact', () => {
  const history: ConversationMessage[] = Array.from({ length: 55 }, (_, index) => [{ role: 'user' as const, content: `问题 ${index}` }, { role: 'assistant' as const, content: `回应 ${index}` }]).flat()
  history.push({ role: 'user', content: '最新问题' })
  const next = requestMessages(history)
  assert.ok(next.length <= 80)
  assert.equal(next[0].role, 'user')
  assert.equal(next.at(-1)?.content, '最新问题')
  assert.equal(history.length, 111)
})

test('text budget drops oldest complete turns and rejects oversized newest input before it is sent', () => {
  const history: ConversationMessage[] = [{ role: 'user', content: '旧'.repeat(60_000) }, { role: 'assistant', content: '回应'.repeat(20_000) }, { role: 'user', content: '新问题' }]
  assert.deepEqual(requestMessages(history), [history[2]])
  assert.throws(() => requestMessages([{ role: 'user', content: '字'.repeat(100_001) }]), /100000/)
})
