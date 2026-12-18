import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DOMParser as LinkedomDOMParser } from 'linkedom'
import {
  composeFromMessage,
  composeToDraftInput,
  composeToSendInput,
  draftToCompose,
  formatAddressList,
  forwardSubject,
  hydrateDraftQuotes,
  isValidEmailAddress,
  parseAddressText,
  prependReplyContent,
  quoteHeaderOf,
  remoteDraftToCompose,
  replySubject,
  serializeAddressList,
  textToHtml,
} from '../src/page/shared/compose/compose'
import { isEditorEmpty } from '../src/page/shared/compose/editor/editor-state'
import {
  cleanQuoteHtml,
  escapeTextWithBreaks,
} from '../src/page/shared/compose/editor/serialize'
import type {
  DraftRow,
  MailBodyView,
  MailMessageMeta,
} from '../src/page/shared/types'

const account = { id: 'acc-1', email: 'me@example.com' }

function metaOf(overrides: Partial<MailMessageMeta> = {}): MailMessageMeta {
  return {
    ref: 'email://acc-1/INBOX/7',
    accountId: 'acc-1',
    folder: 'INBOX',
    uid: 7,
    messageId: '<original@example.com>',
    references: ['<root@example.com>'],
    subject: '项目进展',
    from: [{ name: 'Alice', addr: 'alice@example.com' }],
    to: [
      { name: 'Me', addr: 'me@example.com' },
      { name: 'Bob', addr: 'bob@example.com' },
    ],
    cc: [
      { name: 'Bob', addr: 'bob@example.com' },
      { name: 'Carol', addr: 'carol@example.com' },
    ],
    bcc: [],
    date: Date.UTC(2026, 0, 2, 3, 4),
    flags: [],
    unread: true,
    flagged: false,
    hasAttachment: false,
    attachments: [],
    ...overrides,
  }
}

function bodyOf(overrides: Partial<MailBodyView> = {}): MailBodyView {
  return {
    ref: 'email://acc-1/INBOX/7',
    header: {
      messageId: '<original@example.com>',
      subject: '项目进展',
      from: [{ name: 'Alice', addr: 'alice@example.com' }],
      to: [{ name: 'Me', addr: 'me@example.com' }],
      cc: [],
      date: Date.UTC(2026, 0, 2, 3, 4),
    },
    text: '正文',
    html: '<p>正文</p>',
    inlineImages: [],
    inlineImagesSkipped: [],
    inlineImagesOmitted: false,
    attachments: [],
    remoteImages: [],
    truncated: false,
    ...overrides,
  }
}

/** Node 没有 DOMParser；引用图片归一化测试临时借用 linkedom。 */
function withDOMParser<T>(run: () => T): T {
  const global = globalThis as { DOMParser?: unknown }
  const previous = global.DOMParser
  global.DOMParser = LinkedomDOMParser
  try {
    return run()
  } finally {
    global.DOMParser = previous
  }
}

test('回复主题只加一次 Re: 前缀', () => {
  assert.equal(replySubject('进展'), 'Re: 进展')
  assert.equal(replySubject('Re: 进展'), 'Re: 进展')
  assert.equal(replySubject('RE:进展'), 'RE:进展')
  assert.equal(replySubject(''), 'Re: (无主题)')
})

test('转发主题只加一次 Fwd: 前缀', () => {
  assert.equal(forwardSubject('进展'), 'Fwd: 进展')
  assert.equal(forwardSubject('Fwd: 进展'), 'Fwd: 进展')
  assert.equal(forwardSubject('FW: 进展'), 'FW: 进展')
})

test('回复：排除自己，写入 In-Reply-To 与 References', () => {
  const compose = composeFromMessage(metaOf(), 'reply', account)
  assert.equal(compose.mode, 'reply')
  assert.equal(compose.to, 'Alice <alice@example.com>')
  assert.equal(compose.cc, '')
  assert.equal(compose.subject, 'Re: 项目进展')
  assert.equal(compose.inReplyTo, '<original@example.com>')
  assert.deepEqual(compose.references, [
    '<root@example.com>',
    '<original@example.com>',
  ])
})

test('回复预填正文：纯文本放在引用块前并保留原引用', () => {
  const base = composeFromMessage(metaOf(), 'reply', account, bodyOf())
  const compose = prependReplyContent(base, {
    text: '收到 & 处理\n第二行',
  })
  assert.ok(compose.body.startsWith('<p>收到 &amp; 处理<br>第二行</p>'))
  assert.ok(!compose.body.startsWith('<p></p>'))
  assert.match(compose.body, /data-email-quote=""/)
  assert.match(compose.body, /data-quote-source="email:\/\/acc-1\/INBOX\/7"/)
  assert.ok(compose.body.endsWith('</div><p></p>'))
  // 收件人、主题、回复头与引用图片映射保持原样。
  assert.equal(compose.to, base.to)
  assert.equal(compose.subject, base.subject)
  assert.equal(compose.inReplyTo, base.inReplyTo)
  assert.deepEqual(compose.references, base.references)
  assert.deepEqual(compose.quoteImages, base.quoteImages)
})

test('回复预填正文：HTML 优先于纯文本，无正文时保持原样', () => {
  const base = composeFromMessage(metaOf(), 'replyAll', account)
  const html = '<p>已确认，<strong>按计划</strong>。</p>'
  const compose = prependReplyContent(base, { text: '忽略我', html })
  assert.ok(compose.body.startsWith(html))
  assert.ok(!compose.body.includes('忽略我'))
  assert.match(compose.body, /data-email-quote=""/)

  assert.equal(prependReplyContent(base), base)
  assert.equal(prependReplyContent(base, { text: '  \n ' }), base)
  assert.equal(prependReplyContent(base, { html: '' }), base)
})

test('全部回复：原发件人和收件人进收件人，原抄送进抄送且去重', () => {
  const compose = composeFromMessage(metaOf(), 'replyAll', account)
  assert.equal(
    compose.to,
    'Alice <alice@example.com>\nBob <bob@example.com>',
  )
  assert.equal(compose.cc, 'Carol <carol@example.com>')
})

test('全部回复：自己发出的邮件，收件人来自原收件人且抄送不重复', () => {
  const compose = composeFromMessage(
    metaOf({
      from: [{ addr: 'me@example.com' }],
      to: [
        { name: 'Bob', addr: 'bob@example.com' },
        { addr: 'me@example.com' },
      ],
      cc: [
        { name: 'Bob', addr: 'bob@example.com' },
        { name: 'Carol', addr: 'carol@example.com' },
      ],
    }),
    'replyAll',
    account,
  )
  assert.equal(compose.to, 'Bob <bob@example.com>')
  assert.equal(compose.cc, 'Carol <carol@example.com>')
})

test('全部回复：自己给自己发邮件时保留自己作为收件人', () => {
  const compose = composeFromMessage(
    metaOf({
      from: [{ addr: 'me@example.com' }],
      to: [{ addr: 'me@example.com' }],
      cc: [],
    }),
    'replyAll',
    account,
  )
  assert.equal(compose.to, 'me@example.com')
  assert.equal(compose.cc, '')
})

test('发件人是自己时回复给自己', () => {
  const compose = composeFromMessage(
    metaOf({ from: [{ addr: 'me@example.com' }] }),
    'reply',
    account,
  )
  assert.equal(compose.to, 'me@example.com')
})

test('转发：不填收件人、不加引用头、正文只有头信息', () => {
  const compose = composeFromMessage(metaOf(), 'forward', account)
  assert.equal(compose.mode, 'forward')
  assert.equal(compose.to, '')
  assert.equal(compose.subject, 'Fwd: 项目进展')
  assert.equal(compose.inReplyTo, undefined)
  assert.deepEqual(compose.references, [])
  assert.match(compose.body, /转发的邮件/)
  assert.match(compose.body, /Alice &lt;alice@example\.com&gt;/)
})

test('地址解析只按换行分隔，姓名里的逗号原样保留', () => {
  assert.deepEqual(
    parseAddressText(
      'Doe, John <john@example.com>\n"Smith, Alice" <alice@example.com>\nbob@example.com\n',
    ),
    [
      { name: 'Doe, John', addr: 'john@example.com' },
      { name: 'Smith, Alice', addr: 'alice@example.com' },
      { addr: 'bob@example.com' },
    ],
  )
  assert.deepEqual(parseAddressText(' \n  '), [])
})

test('地址串序列化：一行一个地址，往返保留逗号姓名', () => {
  const addresses = [
    { name: 'Doe, John', addr: 'john@example.com' },
    { addr: 'bob@example.com' },
  ]
  assert.equal(
    serializeAddressList(addresses),
    'Doe, John <john@example.com>\nbob@example.com',
  )
  assert.deepEqual(
    parseAddressText(serializeAddressList(addresses)),
    addresses,
  )
  // 只读展示仍用逗号分隔。
  assert.equal(
    formatAddressList(addresses),
    'Doe, John <john@example.com>, bob@example.com',
  )
})

test('页面侧邮箱校验只判断基本结构', () => {
  assert.equal(isValidEmailAddress('alice@example.com'), true)
  assert.equal(isValidEmailAddress('  bob@sub.example.cn  '), true)
  assert.equal(isValidEmailAddress('alice@example'), false)
  assert.equal(isValidEmailAddress('alice.example.com'), false)
  assert.equal(isValidEmailAddress('a b@example.com'), false)
  assert.equal(isValidEmailAddress(''), false)
})

test('textToHtml 先转义再换行，不注入标签', () => {
  assert.equal(
    textToHtml('<b>hi</b> & "x"\nline2'),
    '<p>&lt;b&gt;hi&lt;/b&gt; &amp; &quot;x&quot;<br>line2</p>',
  )
  assert.equal(
    textToHtml('first\n\nsecond'),
    '<p>first</p><p>second</p>',
  )
})

test('草稿往返：HTML 与收件人保持', () => {
  const draft: DraftRow = {
    id: 'draft-1',
    accountId: 'acc-1',
    inReplyTo: '<original@example.com>',
    references: ['<original@example.com>'],
    to: [
      { name: 'Doe, John', addr: 'john@example.com' },
      { addr: 'bob@example.com' },
    ],
    cc: [{ addr: 'bob@example.com' }],
    bcc: [],
    subject: 'Re: 项目进展',
    bodyHtml: '<p>收到</p>',
    attachments: [
      { token: 'tmp:draft/a.pdf', name: 'a.pdf', size: 10 },
    ],
    updatedAt: 1,
  }
  const compose = draftToCompose(draft)
  assert.equal(compose.body, '<p>收到</p>')
  assert.equal(compose.draftId, 'draft-1')
  assert.equal(compose.attachments[0]!.name, 'a.pdf')

  const input = composeToDraftInput(compose)
  assert.equal(input['bodyHtml'], '<p>收到</p>')
  assert.equal(input['bodyText'], undefined)
  assert.deepEqual(input['to'], [
    { name: 'Doe, John', addr: 'john@example.com' },
    { addr: 'bob@example.com' },
  ])
})

test('旧纯文本草稿转换为 HTML 后再进编辑器', () => {
  const draft: DraftRow = {
    id: 'draft-2',
    accountId: 'acc-1',
    references: [],
    to: [],
    cc: [],
    bcc: [],
    subject: '旧草稿',
    bodyText: '<b>不是标签</b>\n第二行',
    attachments: [],
    updatedAt: 1,
  }
  const compose = draftToCompose(draft)
  assert.equal(
    compose.body,
    '<p>&lt;b&gt;不是标签&lt;/b&gt;<br>第二行</p>',
  )
})

test('云端草稿恢复为写信状态：收件人、正文、附件与来源引用', () => {
  const meta = metaOf({
    ref: 'email://acc-1/Drafts/9',
    folder: 'Drafts',
    uid: 9,
    bcc: [{ addr: 'secret@example.com' }],
    inReplyTo: '<original@example.com>',
  })
  const compose = remoteDraftToCompose(
    meta,
    bodyOf({ html: '<p>云端<b>草稿</b></p>' }),
    'acc-1',
    [{ token: 'tmp:mail/att-1', name: 'a.pdf', size: 10 }],
  )
  assert.equal(compose.mode, 'new')
  assert.equal(compose.accountId, 'acc-1')
  assert.equal(compose.to, 'Me <me@example.com>\nBob <bob@example.com>')
  assert.equal(compose.cc, 'Bob <bob@example.com>\nCarol <carol@example.com>')
  assert.equal(compose.bcc, 'secret@example.com')
  assert.equal(compose.subject, '项目进展')
  assert.equal(compose.body, '<p>云端<b>草稿</b></p>')
  assert.equal(compose.attachments[0]!.name, 'a.pdf')
  assert.equal(compose.inReplyTo, '<original@example.com>')
  assert.deepEqual(compose.references, ['<root@example.com>'])
  assert.equal(compose.remoteDraftRef, 'email://acc-1/Drafts/9')
  assert.equal(compose.draftId, undefined)
})

test('云端草稿只有纯文本时转成 HTML 并转义', () => {
  const body = bodyOf({ text: '<b>不是标签</b>\n第二行' })
  delete body.html
  const compose = remoteDraftToCompose(metaOf(), body, 'acc-1')
  assert.equal(
    compose.body,
    '<p>&lt;b&gt;不是标签&lt;/b&gt;<br>第二行</p>',
  )
})

test('发送入参：始终提供 html，并可用编辑器最新内容覆盖', () => {
  const compose = composeFromMessage(metaOf(), 'reply', account)
  Object.assign(compose, {
    bcc: 'secret@example.com',
    body: '<p>旧内容</p>',
  })
  const input = composeToSendInput(compose, '<p>最新 <strong>内容</strong></p>')
  assert.equal(input['html'], '<p>最新 <strong>内容</strong></p>')
  assert.equal(input['text'], undefined)
  assert.deepEqual(input['bcc'], [{ addr: 'secret@example.com' }])
  assert.equal(input['saveCopy'], true)
})

test('引用头：回复与转发的格式与缺省字段', () => {
  const header = quoteHeaderOf(metaOf(), 'reply')
  assert.match(header, /^---------- 原始邮件 ----------/)
  assert.match(header, /\n发件人：Alice <alice@example\.com>/)
  assert.match(header, /\n收件人：Me <me@example\.com>, Bob <bob@example\.com>/)
  assert.match(header, /\n抄送：Bob <bob@example\.com>, Carol <carol@example\.com>/)
  assert.match(header, /\n时间：/)
  assert.match(header, /\n主题：项目进展$/)

  const forward = quoteHeaderOf(metaOf({ to: [], cc: [] }), 'forward')
  assert.match(forward, /^---------- 转发的邮件 ----------/)
  assert.doesNotMatch(forward, /收件人：/)
  assert.doesNotMatch(forward, /抄送：/)
})

test('回复：生成折叠的引用块，原文放在属性里', () => {
  const compose = composeFromMessage(
    metaOf(),
    'reply',
    account,
    bodyOf(),
  )
  assert.match(compose.body, /^<p><\/p><div /)
  assert.match(compose.body, /data-email-quote=""/)
  assert.match(
    compose.body,
    /data-quote-source="email:\/\/acc-1\/INBOX\/7"/,
  )
  assert.match(
    compose.body,
    /data-quote-header="[^"]*发件人：Alice &lt;alice@example\.com&gt;/,
  )
  assert.match(compose.body, /data-quote-collapsed="true"/)
  assert.match(compose.body, /data-quote-edited="false"/)
  assert.match(
    compose.body,
    /data-quote-html="&lt;p&gt;正文&lt;\/p&gt;"/,
  )
  assert.match(compose.body, /<div data-email-quote[^>]*><\/div><p><\/p>$/)
})

test('引用图片归一化为 cid，data URL 只进 quoteImages', () => {
  withDOMParser(() => {
    const compose = composeFromMessage(
      metaOf(),
      'reply',
      account,
      bodyOf({
        html:
          '<p>正文</p><img src="data:image/png;base64,AAAA" alt="图" data-inline-cid="inline-1">',
      }),
    )
    assert.equal(
      compose.quoteImages['inline-1'],
      'data:image/png;base64,AAAA',
    )
    assert.match(compose.body, /src=&quot;cid:inline-1&quot;/)
    assert.ok(!compose.body.includes('data-inline-cid'))
    assert.ok(!compose.body.includes('data:image/png;base64'))
  })
})

test('引用 HTML 超过 1.5MB 时不写属性，标记 htmlOmitted', () => {
  const html = `<p>${'x'.repeat(1_500_001)}</p>`
  const compose = composeFromMessage(
    metaOf(),
    'reply',
    account,
    bodyOf({ html }),
  )
  assert.doesNotMatch(compose.body, /data-quote-html=/)
  assert.match(compose.body, /data-quote-html-omitted="true"/)
})

test('发送前还原远程图并清理编辑器内部属性', () => {
  const cleaned = cleanQuoteHtml(
    '<a href="https://example.com" data-email-link="true">链接</a>' +
      '<img src="" alt="远程" data-remote-src="https://cdn.example/a.png?x=1&amp;y=2">' +
      '<img src="cid:i-1" alt="内嵌" data-inline-cid="i-1">',
  )
  assert.ok(!cleaned.includes('data-email-link'))
  assert.ok(!cleaned.includes('data-remote-src'))
  assert.ok(!cleaned.includes('data-inline-cid'))
  assert.ok(
    cleaned.includes('<img src="https://cdn.example/a.png?x=1&amp;y=2"'),
  )
  assert.ok(cleaned.includes('src="cid:i-1"'))
  assert.ok(cleaned.includes('data-email-link') === false)
})

test('引用头转义后按行输出 <br>', () => {
  assert.equal(
    escapeTextWithBreaks('第一行\n<b>第二行</b>'),
    '第一行<br>&lt;b&gt;第二行&lt;/b&gt;',
  )
})

test('编辑器空状态：空段落算空，引用/图片/表格算非空', () => {
  assert.equal(isEditorEmpty(''), true)
  assert.equal(isEditorEmpty('<p></p>'), true)
  assert.equal(isEditorEmpty('<p><br></p>'), true)
  assert.equal(isEditorEmpty('<p> </p><p>&nbsp;</p>'), true)
  assert.equal(isEditorEmpty('<p>正文</p>'), false)
  assert.equal(isEditorEmpty('<p><img src="data:image/png;base64,AA"></p>'), false)
  assert.equal(isEditorEmpty('<table><tbody><tr><td>x</td></tr></tbody></table>'), false)
  assert.equal(isEditorEmpty('<hr>'), false)
  assert.equal(
    isEditorEmpty('<div data-email-quote="" data-quote-id="q-1"></div>'),
    false,
  )
})

async function withDOMParserAsync<T>(run: () => Promise<T>): Promise<T> {
  const global = globalThis as { DOMParser?: unknown }
  const previous = global.DOMParser
  global.DOMParser = LinkedomDOMParser
  try {
    return await run()
  } finally {
    global.DOMParser = previous
  }
}

function draftWithQuote(overrides: Partial<DraftRow> = {}): DraftRow {
  return {
    id: 'draft-quote',
    accountId: 'acc-1',
    references: [],
    to: [],
    cc: [],
    bcc: [],
    subject: 'Re: 项目进展',
    bodyHtml:
      '<p>回复</p><div data-email-quote="" data-quote-id="quote-1" ' +
      'data-quote-source="email://acc-1/INBOX/7" data-quote-header="头" ' +
      'data-quote-collapsed="true" data-quote-edited="false" ' +
      'data-quote-html-omitted="true"></div>',
    attachments: [],
    updatedAt: 1,
    ...overrides,
  }
}

test('草稿恢复：htmlOmitted 引用按 sourceRef 回填并重建图片映射', async () => {
  await withDOMParserAsync(async () => {
    const compose = await hydrateDraftQuotes(
      draftToCompose(draftWithQuote()),
      async () => bodyOf({
        html: '<p>原文</p><img src="data:image/png;base64,AAAA" data-inline-cid="inline-1">',
      }),
    )
    assert.match(compose.body, /data-quote-html-omitted="false"/)
    assert.match(compose.body, /data-quote-html="[^"]*原文/)
    assert.equal(compose.quoteImages['inline-1'], 'data:image/png;base64,AAAA')
    assert.match(compose.body, /src=&quot;cid:inline-1&quot;/)
  })
})

test('草稿恢复：用户编辑过的引用不被源正文覆盖，但补齐图片映射', async () => {
  await withDOMParserAsync(async () => {
    const draft = draftWithQuote({
      bodyHtml:
        '<div data-email-quote="" data-quote-id="quote-1" ' +
        'data-quote-source="email://acc-1/INBOX/7" data-quote-header="头" ' +
        'data-quote-collapsed="false" data-quote-edited="true" ' +
        'data-quote-html="&lt;p&gt;用户改过&lt;/p&gt;" ' +
        'data-quote-html-omitted="false"></div>',
    })
    const compose = await hydrateDraftQuotes(
      draftToCompose(draft),
      async () => bodyOf({
        html: '<p>源正文</p><img src="data:image/png;base64,BBBB" data-inline-cid="inline-2">',
      }),
    )
    assert.match(compose.body, /用户改过/)
    assert.ok(!compose.body.includes('源正文'))
    assert.equal(compose.quoteImages['inline-2'], 'data:image/png;base64,BBBB')
  })
})

test('草稿恢复：源邮件拉取失败时保持草稿原样', async () => {
  await withDOMParserAsync(async () => {
    const draft = draftWithQuote()
    const compose = await hydrateDraftQuotes(
      draftToCompose(draft),
      async () => {
        throw new Error('离线')
      },
    )
    assert.equal(compose.body, draft.bodyHtml)
    assert.deepEqual(compose.quoteImages, {})
  })
})
