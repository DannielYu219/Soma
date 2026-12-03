import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareRequestContent } from '../src/lib/requestContext.ts'
import { newCreatorDocument, editChapter } from '../src/lib/creator.ts'

test('frozen turn context survives serialization and subsequent manuscript edits', () => {
  const doc = newCreatorDocument({ title: '小说', text: '旧稿' })
  const frozen = prepareRequestContent('讨论主旨', doc, new Date('2026-11-10T12:00:00Z'))
  const saved = JSON.parse(JSON.stringify({ requestContent: frozen }))
  const next = editChapter(doc, doc.activeChapterId, { text: '新稿' })
  const current = prepareRequestContent('继续', next, new Date('2026-11-11T12:00:00Z'))
  assert.equal(saved.requestContent, frozen)
  assert.match(frozen, /旧稿/)
  assert.doesNotMatch(frozen, /新稿/)
  assert.match(current, /新稿/)
  assert.ok(frozen.indexOf('旧稿') < frozen.indexOf('讨论主旨'))
  assert.equal(prepareRequestContent('你好', null, new Date('2026-11-10T12:00:00Z')).includes('当前作品'), false)
})
