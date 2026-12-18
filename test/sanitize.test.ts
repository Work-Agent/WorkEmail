import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeEmailHtml } from '../src/logic/mime/sanitize'

const DATA_URL = 'data:image/png;base64,AAAA'

function sanitize(html: string) {
  return sanitizeEmailHtml(html, {
    inlineImages: [
      {
        contentId: 'inline-1',
        contentType: 'image/png',
        size: 3,
        dataUrl: DATA_URL,
      },
    ],
    inlineImagesSkipped: [
      {
        contentId: 'big-1',
        part: '5',
        contentType: 'image/png',
        size: 3 * 1024 * 1024,
        reason: 'over_budget',
      },
    ],
  })
}

test('清除脚本、表单、iframe、style 与事件属性', () => {
  const result = sanitize(`
    <html><head><style>body{display:none}</style>
    <script>alert(1)</script></head>
    <body onload="alert(1)">
      <form action="https://evil.example"><input name="x"></form>
      <iframe src="https://evil.example"></iframe>
      <p onclick="alert(2)" style="color: red; background-image: url(https://evil/x.png)">文字</p>
      <a href="javascript:alert(3)">坏链接</a>
    </body></html>
  `)
  assert.ok(!result.html.includes('<script'))
  assert.ok(!result.html.includes('<form'))
  assert.ok(!result.html.includes('<iframe'))
  assert.ok(!result.html.includes('onclick'))
  assert.ok(!result.html.includes('onload'))
  assert.ok(!result.html.includes('javascript:'))
  assert.ok(!result.html.includes('url('))
  assert.ok(result.html.includes('color:red'))
  assert.ok(result.html.includes('文字'))
})

test('外链保留受控属性，远程图片零网络请求', () => {
  const result = sanitize(`
    <a href="https://example.com/a" title="t">链接</a>
    <img src="https://tracker.example/p.gif" alt="追踪像素">
  `)
  assert.ok(result.html.includes('data-email-link="true"'))
  assert.ok(result.html.includes('href="https://example.com/a"'))
  assert.ok(!result.html.includes('<img src="https://tracker.example'))
  assert.ok(result.html.includes('data-remote-src="https://tracker.example/p.gif"'))
  assert.deepEqual(result.remoteImages, [
    { src: 'https://tracker.example/p.gif', alt: '追踪像素' },
  ])
})

test('远程图片占位保留原 alt，缺失时补默认文案', () => {
  const result = sanitize(
    '<img src="https://cdn.example/a.png"><img src="https://cdn.example/b.png" alt="图表">',
  )
  assert.ok(result.html.includes('alt="远程图片未加载"'))
  assert.ok(result.html.includes('alt="图表"'))
})

test('远程图片去重且不限制数量', () => {
  const images = Array.from(
    { length: 105 },
    (_, index) => `<img src="https://cdn.example/${index}.png">`,
  )
  const result = sanitize(`${images.join('')}<img src="https://cdn.example/0.png">`)
  assert.equal(result.remoteImages.length, 105)
})

test('1×1 与隐藏追踪像素被整体移除，不进入远程图片清单', () => {
  const html = [
    '<p>a<img src="https://track.example/open.gif" width="1" height="1" style="width:1px;height:1px">b</p>',
    '<img src="https://track.example/display.gif" style="display:none">',
    '<img src="https://track.example/visibility.gif" style="visibility: hidden">',
    '<img src="https://track.example/opacity.gif" style="opacity:0">',
    '<img src="https://track.example/hidden.gif" hidden>',
    '<img src="https://cdn.example/photo.png" width="1" height="1" style="width:200px;height:100px" alt="封面">',
  ].join('')
  const result = sanitize(html)
  assert.ok(result.html.includes('<p>ab</p>'))
  assert.ok(!result.html.includes('track.example'))
  assert.ok(result.html.includes('data-remote-src="https://cdn.example/photo.png"'))
  assert.deepEqual(result.remoteImages, [
    { src: 'https://cdn.example/photo.png', alt: '封面' },
  ])
})

test('cid 命中转 data URL；未命中生成占位并标记 inlineImagesOmitted', () => {
  const result = sanitize(`
    <img src="CID:inline-1" alt="内嵌">
    <img src="cid:missing-1">
    <img src="cid:big-1" alt="大图">
  `)
  assert.ok(result.html.includes(`src="${DATA_URL}"`))
  assert.ok(!result.html.includes('data-inline-cid="inline-1"'))
  assert.ok(result.html.includes('data-inline-cid="missing-1"'))
  assert.ok(result.html.includes('data-inline-state="missing"'))
  assert.ok(result.html.includes('data-inline-cid="big-1"'))
  assert.ok(result.html.includes('data-inline-state="over_budget"'))
  assert.equal(result.inlineImagesOmitted, true)
})

test('待加载的 cid 渲染成 pending 占位而不是缺失', () => {
  const result = sanitizeEmailHtml(
    '<img src="cid:pending-1" alt="配图"><img src="cid:pending-1">',
    {
      inlineImages: [],
      inlineImagesSkipped: [],
      inlineImagesPending: [
        {
          contentId: 'pending-1',
          part: '3',
          contentType: 'image/png',
          encoding: 'base64',
          reportedSize: 100,
          alt: '配图',
        },
      ],
    },
  )
  assert.equal(
    result.html.match(/data-inline-state="pending"/g)?.length,
    2,
  )
  assert.ok(result.html.includes('data-inline-cid="pending-1"'))
  assert.ok(!result.html.includes('data-inline-state="missing"'))
  assert.ok(result.html.includes('alt="图片加载中…"'))
  assert.equal(result.inlineImagesOmitted, true)
})

test('总量超出预算的 cid 渲染成可点击占位，不叫超大图片', () => {
  const result = sanitizeEmailHtml('<img src="cid:total-1">', {
    inlineImages: [],
    inlineImagesSkipped: [
      {
        contentId: 'total-1',
        part: '2',
        contentType: 'image/png',
        size: 400 * 1024,
        reason: 'over_total',
      },
    ],
  })
  assert.ok(result.html.includes('data-inline-state="over_total"'))
  assert.ok(result.html.includes('图片较多，点击加载'))
  assert.equal(result.inlineImagesOmitted, true)
})

test('markInlineCids 时保留 cid 与 data URL 的对应关系', () => {
  const result = sanitizeEmailHtml('<img src="cid:inline-1" alt="图">', {
    inlineImages: [
      {
        contentId: 'inline-1',
        contentType: 'image/png',
        size: 3,
        dataUrl: DATA_URL,
      },
    ],
    inlineImagesSkipped: [],
    markInlineCids: true,
  })
  assert.ok(result.html.includes(`src="${DATA_URL}"`))
  assert.ok(result.html.includes('data-inline-cid="inline-1"'))
})

test('data:/相对地址/未知 scheme 的图片一律不可加载', () => {
  const result = sanitize(`
    <img src="data:image/svg+xml;base64,AAAA">
    <img src="/relative/x.png">
    <img src="blob:https://example.com/x">
    <img src="cid:inline-1">
  `)
  assert.ok(!result.html.includes('data:image/svg+xml'))
  assert.ok(!result.html.includes('src="/relative/x.png"'))
  assert.ok(!result.html.includes('blob:'))
  assert.ok(result.html.includes(`src="${DATA_URL}"`))
  assert.equal(result.inlineImagesOmitted, true)
})

test('非 http(s) 链接不保留 href', () => {
  const result = sanitize('<a href="ftp://example.com/x">ftp</a>')
  assert.ok(!result.html.includes('href='))
  assert.ok(!result.html.includes('data-email-link'))
})

test('表格边框的简写、拆分属性与背景简写都保留', () => {
  const result = sanitize(`
    <table border="1" cellspacing="0" cellpadding="0" style="border-collapse:collapse">
      <tr>
        <td style="border:1px solid #ccc;background:#f4f4f5">简写</td>
        <td style="border-width:1px;border-style:solid;border-color:#ddd">拆分</td>
      </tr>
    </table>
  `)
  assert.ok(result.html.includes('border="1"'))
  assert.ok(result.html.includes('border-collapse:collapse'))
  assert.ok(result.html.includes('border:1px solid'))
  assert.ok(result.html.includes('background:'))
  assert.ok(result.html.includes('border-width:1px'))
  assert.ok(result.html.includes('border-style:solid'))
  assert.ok(result.html.includes('border-color:'))
})

test('background 简写里的 url() 仍被拒绝', () => {
  const result = sanitize(
    '<table><tr><td style="background:url(https://evil.example/x.png)">x</td></tr></table>',
  )
  assert.ok(!result.html.includes('url('))
})
