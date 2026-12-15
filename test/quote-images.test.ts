import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseHTML } from 'linkedom'
import {
  applyQuoteImageSources,
  restoreQuoteImageCids,
} from '../src/page/shared/compose/editor/quote-images'

const { document } = parseHTML('<!doctype html><html><body></body></html>')

function containerOf(html: string): HTMLElement {
  const container = document.createElement('div')
  container.innerHTML = html
  return container as unknown as HTMLElement
}

test('进入引用编辑时把 cid 图片换成 data URL', () => {
  const container = containerOf(
    '<p><img src="cid:inline-1" alt="内嵌"></p>' +
      '<p><img src="cid:Mixed-Case" alt="大小写"></p>' +
      '<p><img src="cid:missing" alt="缺失"></p>',
  )
  applyQuoteImageSources(container, {
    'inline-1': 'data:image/png;base64,AAAA',
    'mixed-case': 'data:image/png;base64,BBBB',
  })
  const images = container.querySelectorAll('img')
  assert.equal(images[0]?.getAttribute('src'), 'data:image/png;base64,AAAA')
  assert.equal(images[1]?.getAttribute('src'), 'data:image/png;base64,BBBB')
  // 找不到映射时保留原 cid，不写入虚假地址。
  assert.equal(images[2]?.getAttribute('src'), 'cid:missing')
})

test('完成引用编辑时把 data URL 还原回 cid', () => {
  const container = containerOf(
    '<p><img src="data:image/png;base64,AAAA" alt="内嵌"></p>' +
      '<p><img src="data:image/png;base64,CCCC" alt="新图"></p>',
  )
  restoreQuoteImageCids(container, {
    'inline-1': 'data:image/png;base64,AAAA',
    'inline-2': 'data:image/png;base64,BBBB',
  })
  const images = container.querySelectorAll('img')
  assert.equal(images[0]?.getAttribute('src'), 'cid:inline-1')
  // 用户新插入的图片不属于引用映射，保留 data URL 由发送流程处理。
  assert.equal(images[1]?.getAttribute('src'), 'data:image/png;base64,CCCC')
})
