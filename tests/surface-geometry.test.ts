import assert from 'node:assert/strict'
import test from 'node:test'
import { getCapsulePath, getRoundedRectPath, getSurfaceRadius } from '../src/lib/continuous.ts'

function arcRadii(path: string): number[] {
  return [...path.matchAll(/A ([\d.e+-]+) ([\d.e+-]+)/g)].flatMap(match => [Number(match[1]), Number(match[2])])
}

for (const height of [50, 46]) {
  test(`capsule, multiline input and menus share circular R=${height / 2}`, () => {
    const radius = getSurfaceRadius(height)
    assert.equal(radius, height / 2)
    assert.equal(getCapsulePath(640, height), getRoundedRectPath(640, height, radius))
    for (const [width, boxHeight] of [[640, height], [640, 140], [218, 180], [344, 760], [440, 600]]) {
      const path = getRoundedRectPath(width, boxHeight, radius)
      assert.deepEqual(arcRadii(path), Array(8).fill(radius))
      assert.ok(!/[CcQq]/.test(path), 'no second curve family or smoothing expansion')
    }
  })
}

test('opening dimensions never enlarge the history corner radius', () => {
  const radius = getSurfaceRadius(50)
  for (let frame = 0; frame <= 100; frame++) {
    const width = 50 + 294 * frame / 100
    const height = 50 + 714 * frame / 100
    assert.deepEqual(arcRadii(getRoundedRectPath(width, height, radius)), Array(8).fill(25))
  }
})

test('inset circular corners keep the exact same four centers', () => {
  for (const height of [46, 50, 140, 760]) {
    const width = 640, radius = Math.min(25, height / 2), inset = 1
    const outer = getRoundedRectPath(width, height, radius)
    const inner = getRoundedRectPath(width - 2 * inset, height - 2 * inset, radius - inset)
    const outerR = arcRadii(outer)[0], innerR = arcRadii(inner)[0]
    assert.equal(outerR, innerR + inset)
    assert.equal(width - outerR, width - 2 * inset - innerR + inset)
    assert.equal(height - outerR, height - 2 * inset - innerR + inset)
  }
})

test('only insufficient short sides clamp R; invalid sizes and radii remain safe', () => {
  assert.deepEqual(arcRadii(getRoundedRectPath(100, 30, 25)), Array(8).fill(15))
  assert.equal(getRoundedRectPath(100, 80, Infinity), getRoundedRectPath(100, 80, 40))
  for (const radius of [0, -1, -Infinity, NaN]) assert.equal(getRoundedRectPath(100, 80, radius), 'M 0 0 L 100 0 L 100 80 L 0 80 Z')
  for (const size of [0, -1, Infinity, NaN]) { assert.equal(getRoundedRectPath(size, 80, 25), ''); assert.equal(getRoundedRectPath(100, size, 25), '') }
})
