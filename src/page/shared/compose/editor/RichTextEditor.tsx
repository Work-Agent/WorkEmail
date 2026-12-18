// ─── 富文本编辑器 ───────────────────────────────────────────────────
//
// 非受控：初始 HTML 只在挂载时传入，用户输入后由 onUpdate 防抖回写。
// 发送/存草稿时通过 ref.getHTML() 取最新内容，避免每次按键都序列化。

import DOMPurify from 'dompurify'
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react'
import {
  EditorContent,
  useEditor,
  useEditorState,
  type Editor,
} from '@tiptap/react'
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Eraser,
  ImagePlus,
  IndentDecrease,
  IndentIncrease,
  Italic,
  Link2,
  List,
  ListOrdered,
  Redo2,
  Strikethrough,
  Table2,
  Underline,
  Undo2,
} from 'lucide-react'
import { buildComposeExtensions } from './extensions'
import { isEditorEmpty } from './editor-state'
import { serializeComposeHtml } from './serialize'
import {
  MAX_INLINE_IMAGE_BYTES as MAX_EDITOR_IMAGE_BYTES,
  MAX_INLINE_IMAGE_TOTAL_BYTES as MAX_EDITOR_IMAGE_TOTAL_BYTES,
} from '../../../../shared/limits'

export interface RichTextEditorHandle {
  /** 草稿用：保留 data-quote-*，重新打开时可恢复引用块。 */
  getHTML(): string
  /** 发送用：展开引用、还原远程图、清理内部属性。 */
  getSendHtml(): string
  isEmpty(): boolean
  focus(): void
}

interface RichTextEditorProps {
  initialHtml: string
  disabled?: boolean
  placeholder?: string
  /** 引用内嵌图 cid → data URL。 */
  quoteImages?: Record<string, string>
  autoFocus?: boolean
  onChange?(html: string): void
  /** 图片校验等本端错误；由面板显示在通知条。 */
  onError?(message: string): void
}

const FONT_FAMILIES = [
  { value: '', label: '默认字体' },
  { value: 'Arial, Helvetica, sans-serif', label: 'Arial' },
  { value: 'Helvetica, Arial, sans-serif', label: 'Helvetica' },
  { value: 'Georgia, serif', label: 'Georgia' },
  { value: "'Times New Roman', Times, serif", label: 'Times New Roman' },
  { value: "'Courier New', Courier, monospace", label: 'Courier New' },
  {
    value: "'Microsoft YaHei', 'PingFang SC', sans-serif",
    label: '微软雅黑',
  },
  {
    value: "'PingFang SC', 'Microsoft YaHei', sans-serif",
    label: '苹方',
  },
  { value: 'SimSun, serif', label: '宋体' },
]

const FONT_SIZES = ['12px', '13px', '14px', '16px', '18px', '20px', '24px', '28px', '32px']

export const RichTextEditor = forwardRef<
  RichTextEditorHandle,
  RichTextEditorProps
>(function RichTextEditor(
  {
    initialHtml,
    disabled = false,
    placeholder,
    quoteImages,
    autoFocus = false,
    onChange,
    onError,
  },
  ref,
): JSX.Element {
  const changeRef = useRef(onChange)
  changeRef.current = onChange
  const errorRef = useRef(onError)
  errorRef.current = onError
  const timer = useRef<number | null>(null)
  const initialRef = useRef(initialHtml)
  const editorInstance = useRef<Editor | null>(null)
  const imageInput = useRef<HTMLInputElement>(null)

  async function insertImageFiles(files: File[]): Promise<void> {
    const current = editorInstance.current
    if (!current || disabled) return
    for (const file of files) {
      try {
        const result = await validateImageFile(file)
        if (typeof result === 'string') {
          errorRef.current?.(result)
          continue
        }
        if (
          editorImageBytes(current.getHTML()) + result.bytes >
          MAX_EDITOR_IMAGE_TOTAL_BYTES
        ) {
          errorRef.current?.(
            `正文图片总大小不能超过 ${MAX_EDITOR_IMAGE_TOTAL_BYTES / 1024 / 1024}MB`,
          )
          break
        }
        current
          .chain()
          .focus()
          .setImage({ src: result.dataUrl, alt: file.name })
          .run()
      } catch (cause) {
        errorRef.current?.(errorMessageOf(cause))
      }
    }
  }

  const editor = useEditor({
    extensions: buildComposeExtensions({ placeholder, quoteImages }),
    // 只在挂载时读取；之后以编辑器状态为准，禁止 setContent 重置撤销栈。
    content: initialRef.current,
    editable: !disabled,
    immediatelyRender: false,
    editorProps: {
      attributes: {
        class: 'compose-editor-body',
        spellcheck: 'true',
      },
      // 粘贴是不可信输入边界：先清洗，再校验 data URL 图片，最后进 schema。
      transformPastedHTML: (html: string) => {
        const sanitized = sanitizePastedImageHtml(
          DOMPurify.sanitize(html, {
            FORBID_TAGS: [
              'style',
              'script',
              'iframe',
              'object',
              'embed',
              'form',
              'input',
              'button',
              'textarea',
              'select',
              'option',
              'link',
              'meta',
              'base',
            ],
            FORBID_ATTR: ['srcset', 'sizes'],
            ALLOW_DATA_ATTR: false,
          }),
          editorImageBytes(editorInstance.current?.getHTML() ?? ''),
        )
        if (sanitized.dropped) {
          errorRef.current?.(
            `部分图片未插入：单张不能超过 ${MAX_EDITOR_IMAGE_BYTES / 1024 / 1024}MB，正文图片总量不能超过 ${MAX_EDITOR_IMAGE_TOTAL_BYTES / 1024 / 1024}MB`,
          )
        }
        return sanitized.html
      },
      // 截图/文件粘贴与拖拽统一走图片插入，复用大小与格式校验。
      handlePaste: (_view, event) => {
        const files = imageFilesOf(event.clipboardData?.files)
        if (files.length === 0) return false
        // Excel/Word 复制表格时会同时提供表格 HTML 与图片文件，优先保留表格。
        const pastedHtml = event.clipboardData?.getData('text/html') ?? ''
        if (/<table[\s>]/i.test(pastedHtml)) return false
        event.preventDefault()
        void insertImageFiles(files)
        return true
      },
      handleDrop: (_view, event, _slice, moved) => {
        if (moved) return false
        const files = imageFilesOf(event.dataTransfer?.files)
        if (files.length === 0) return false
        event.preventDefault()
        void insertImageFiles(files)
        return true
      },
    },
    onUpdate: ({ editor: current }) => {
      if (timer.current !== null) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => {
        timer.current = null
        changeRef.current?.(current.getHTML())
      }, 500)
    },
  })

  editorInstance.current = editor

  // 撤销/重做会回退 width/height 属性，但内置缩放 NodeView 只在创建时
  // 应用一次尺寸；这里在文档更新后按节点属性同步一次图片样式。
  useEffect(() => {
    if (!editor) return
    const syncImageSizes = (): void => {
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name !== 'image') return
        const dom = editor.view.nodeDOM(pos)
        if (!(dom instanceof HTMLElement)) return
        if (dom.dataset.resizeState === 'true') return
        const image = dom.querySelector('img')
        if (!image) return
        const width = Number(node.attrs.width)
        const height = Number(node.attrs.height)
        image.style.width =
          Number.isFinite(width) && width > 0 ? `${width}px` : ''
        image.style.height =
          Number.isFinite(height) && height > 0 ? `${height}px` : ''
      })
    }
    editor.on('update', syncImageSizes)
    return () => {
      editor.off('update', syncImageSizes)
    }
  }, [editor])

  useEffect(() => {
    editor?.setEditable(!disabled)
  }, [editor, disabled])

  useEffect(() => {
    if (!editor || !autoFocus || disabled) return
    // 初始内容首块是空段落时，光标落在引用块之前的可输入位置。
    editor.commands.focus('start')
  }, [editor, autoFocus, disabled])

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )

  useImperativeHandle(
    ref,
    () => ({
      getHTML: () => editor?.getHTML() ?? initialRef.current,
      getSendHtml: () =>
        editor ? serializeComposeHtml(editor) : initialRef.current,
      isEmpty: () => isEditorEmpty(editor?.getHTML() ?? initialRef.current),
      focus: () => editor?.commands.focus(),
    }),
    [editor],
  )

  const state = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      if (!current) return null
      const textStyle = current.getAttributes('textStyle') as Record<
        string,
        unknown
      >
      return {
        bold: current.isActive('bold'),
        italic: current.isActive('italic'),
        underline: current.isActive('underline'),
        strike: current.isActive('strike'),
        alignLeft: current.isActive({ textAlign: 'left' }),
        alignCenter: current.isActive({ textAlign: 'center' }),
        alignRight: current.isActive({ textAlign: 'right' }),
        bulletList: current.isActive('bulletList'),
        orderedList: current.isActive('orderedList'),
        link: current.isActive('link'),
        inTable: current.isActive('table'),
        canMerge: current.can().mergeCells(),
        canSplit: current.can().splitCell(),
        canSink: current.can().sinkListItem('listItem'),
        canLift: current.can().liftListItem('listItem'),
        canUndo: current.can().undo(),
        canRedo: current.can().redo(),
        fontFamily:
          typeof textStyle['fontFamily'] === 'string'
            ? textStyle['fontFamily']
            : '',
        fontSize:
          typeof textStyle['fontSize'] === 'string'
            ? textStyle['fontSize']
            : '',
        color:
          typeof textStyle['color'] === 'string' ? textStyle['color'] : '',
        backgroundColor:
          typeof textStyle['backgroundColor'] === 'string'
            ? textStyle['backgroundColor']
            : '',
      }
    },
  })

  const ready = Boolean(editor) && !disabled
  const disabledState = !ready

  function run(command: (current: Editor) => void): void {
    if (!editor || disabled) return
    command(editor)
  }

  function editLink(): void {
    if (!editor || disabled) return
    const previous = editor.getAttributes('link')['href']
    const input = window.prompt(
      '链接地址（http / https / mailto / tel）',
      typeof previous === 'string' ? previous : 'https://',
    )
    if (input === null) return
    const href = input.trim()
    if (!href) {
      editor.chain().focus().extendMarkRange('link').unsetLink().run()
      return
    }
    if (!/^(?:https?:\/\/|mailto:|tel:)/i.test(href)) {
      window.alert('只支持 http、https、mailto、tel 链接')
      return
    }
    if (editor.state.selection.empty) {
      editor
        .chain()
        .focus()
        .insertContent({
          type: 'text',
          text: href,
          marks: [{ type: 'link', attrs: { href } }],
        })
        .run()
      return
    }
    editor
      .chain()
      .focus()
      .extendMarkRange('link')
      .setLink({ href })
      .run()
  }

  return (
    <div className={`compose-editor${disabled ? ' is-disabled' : ''}`}>
      <div className="editor-toolbar" role="toolbar" aria-label="格式工具栏">
        <div className="editor-toolbar-group">
          <ToolButton
            title="加粗"
            active={state?.bold}
            disabled={disabledState}
            onClick={() =>
              run((current) => current.chain().focus().toggleBold().run())
            }
          >
            <Bold size={14} />
          </ToolButton>
          <ToolButton
            title="斜体"
            active={state?.italic}
            disabled={disabledState}
            onClick={() =>
              run((current) => current.chain().focus().toggleItalic().run())
            }
          >
            <Italic size={14} />
          </ToolButton>
          <ToolButton
            title="下划线"
            active={state?.underline}
            disabled={disabledState}
            onClick={() =>
              run((current) => current.chain().focus().toggleUnderline().run())
            }
          >
            <Underline size={14} />
          </ToolButton>
          <ToolButton
            title="删除线"
            active={state?.strike}
            disabled={disabledState}
            onClick={() =>
              run((current) => current.chain().focus().toggleStrike().run())
            }
          >
            <Strikethrough size={14} />
          </ToolButton>
        </div>

        <div className="editor-toolbar-group">
          <select
            className="editor-select"
            title="字体"
            value={state?.fontFamily ?? ''}
            disabled={disabledState}
            onChange={(event) => {
              const value = event.target.value
              run((current) =>
                value
                  ? current.chain().focus().setFontFamily(value).run()
                  : current.chain().focus().unsetFontFamily().run(),
              )
            }}
          >
            {FONT_FAMILIES.map((item) => (
              <option key={item.label} value={item.value}>
                {item.label}
              </option>
            ))}
            {state?.fontFamily &&
              !FONT_FAMILIES.some(
                (item) => item.value === state.fontFamily,
              ) && <option value={state.fontFamily}>{state.fontFamily}</option>}
          </select>
          <select
            className="editor-select editor-select-size"
            title="字号"
            value={state?.fontSize ?? ''}
            disabled={disabledState}
            onChange={(event) => {
              const value = event.target.value
              run((current) =>
                value
                  ? current.chain().focus().setFontSize(value).run()
                  : current.chain().focus().unsetFontSize().run(),
              )
            }}
          >
            <option value="">默认字号</option>
            {FONT_SIZES.map((size) => (
              <option key={size} value={size}>
                {size.replace('px', '')}
              </option>
            ))}
            {state?.fontSize &&
              !FONT_SIZES.includes(state.fontSize) && (
                <option value={state.fontSize}>
                  {state.fontSize.replace('px', '')}
                </option>
              )}
          </select>
        </div>

        <div className="editor-toolbar-group">
          <label className="editor-color" title="文字颜色">
            <span className="editor-color-label">A</span>
            <input
              type="color"
              value={normalizeColor(state?.color, '#18181b')}
              disabled={disabledState}
              onChange={(event) =>
                run((current) =>
                  current.chain().focus().setColor(event.target.value).run(),
                )
              }
            />
          </label>
          <label className="editor-color" title="背景色">
            <span className="editor-color-label editor-color-fill" />
            <input
              type="color"
              value={normalizeColor(state?.backgroundColor, '#ffffff')}
              disabled={disabledState}
              onChange={(event) =>
                run((current) =>
                  current
                    .chain()
                    .focus()
                    .setBackgroundColor(event.target.value)
                    .run(),
                )
              }
            />
          </label>
        </div>

        <div className="editor-toolbar-group">
          <ToolButton
            title="左对齐"
            active={state?.alignLeft}
            disabled={disabledState}
            onClick={() =>
              run((current) =>
                current.chain().focus().setTextAlign('left').run(),
              )
            }
          >
            <AlignLeft size={14} />
          </ToolButton>
          <ToolButton
            title="居中"
            active={state?.alignCenter}
            disabled={disabledState}
            onClick={() =>
              run((current) =>
                current.chain().focus().setTextAlign('center').run(),
              )
            }
          >
            <AlignCenter size={14} />
          </ToolButton>
          <ToolButton
            title="右对齐"
            active={state?.alignRight}
            disabled={disabledState}
            onClick={() =>
              run((current) =>
                current.chain().focus().setTextAlign('right').run(),
              )
            }
          >
            <AlignRight size={14} />
          </ToolButton>
        </div>

        <div className="editor-toolbar-group">
          <ToolButton
            title="无序列表"
            active={state?.bulletList}
            disabled={disabledState}
            onClick={() =>
              run((current) =>
                current.chain().focus().toggleBulletList().run(),
              )
            }
          >
            <List size={14} />
          </ToolButton>
          <ToolButton
            title="有序列表"
            active={state?.orderedList}
            disabled={disabledState}
            onClick={() =>
              run((current) =>
                current.chain().focus().toggleOrderedList().run(),
              )
            }
          >
            <ListOrdered size={14} />
          </ToolButton>
          <ToolButton
            title="减少缩进"
            disabled={disabledState || !state?.canLift}
            onClick={() =>
              run((current) =>
                current.chain().focus().liftListItem('listItem').run(),
              )
            }
          >
            <IndentDecrease size={14} />
          </ToolButton>
          <ToolButton
            title="增加缩进"
            disabled={disabledState || !state?.canSink}
            onClick={() =>
              run((current) =>
                current.chain().focus().sinkListItem('listItem').run(),
              )
            }
          >
            <IndentIncrease size={14} />
          </ToolButton>
        </div>

        <div className="editor-toolbar-group">
          <ToolButton
            title="链接"
            active={state?.link}
            disabled={disabledState}
            onClick={editLink}
          >
            <Link2 size={14} />
          </ToolButton>
          <ToolButton
            title="清除格式"
            disabled={disabledState}
            onClick={() =>
              run((current) =>
                current.chain().focus().unsetAllMarks().clearNodes().run(),
              )
            }
          >
            <Eraser size={14} />
          </ToolButton>
          <ToolButton
            title="插入图片（插入后可拖动右下角调整大小）"
            disabled={disabledState}
            onClick={() => imageInput.current?.click()}
          >
            <ImagePlus size={14} />
          </ToolButton>
          <input
            ref={imageInput}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            hidden
            onChange={(event) => {
              const files = event.target.files
                ? Array.from(event.target.files)
                : []
              event.target.value = ''
              void insertImageFiles(files)
            }}
          />
        </div>

        <div className="editor-toolbar-group">
          <TablePicker
            disabled={disabledState}
            onPick={(rows, cols) =>
              run((current) =>
                current
                  .chain()
                  .focus()
                  .insertTable({ rows, cols, withHeaderRow: true })
                  .run(),
              )
            }
          />
          {state?.inTable && (
            <>
              <TextToolButton
                title="在上方插入行"
                onClick={() =>
                  run((current) =>
                    current.chain().focus().addRowBefore().run(),
                  )
                }
              >
                ↑行
              </TextToolButton>
              <TextToolButton
                title="在下方插入行"
                onClick={() =>
                  run((current) =>
                    current.chain().focus().addRowAfter().run(),
                  )
                }
              >
                ↓行
              </TextToolButton>
              <TextToolButton
                title="在左侧插入列"
                onClick={() =>
                  run((current) =>
                    current.chain().focus().addColumnBefore().run(),
                  )
                }
              >
                ←列
              </TextToolButton>
              <TextToolButton
                title="在右侧插入列"
                onClick={() =>
                  run((current) =>
                    current.chain().focus().addColumnAfter().run(),
                  )
                }
              >
                →列
              </TextToolButton>
              <TextToolButton
                title="删除当前行"
                onClick={() =>
                  run((current) => current.chain().focus().deleteRow().run())
                }
              >
                删行
              </TextToolButton>
              <TextToolButton
                title="删除当前列"
                onClick={() =>
                  run((current) => current.chain().focus().deleteColumn().run())
                }
              >
                删列
              </TextToolButton>
              <TextToolButton
                title="合并选中的单元格"
                disabled={!state?.canMerge}
                onClick={() =>
                  run((current) => current.chain().focus().mergeCells().run())
                }
              >
                合并
              </TextToolButton>
              <TextToolButton
                title="拆分当前单元格"
                disabled={!state?.canSplit}
                onClick={() =>
                  run((current) => current.chain().focus().splitCell().run())
                }
              >
                拆分
              </TextToolButton>
              <TextToolButton
                title="切换表头行"
                onClick={() =>
                  run((current) => current.chain().focus().toggleHeaderRow().run())
                }
              >
                表头
              </TextToolButton>
              <TextToolButton
                title="删除整个表格"
                onClick={() =>
                  run((current) => current.chain().focus().deleteTable().run())
                }
              >
                删表
              </TextToolButton>
            </>
          )}
        </div>

        <div className="editor-toolbar-group editor-toolbar-end">
          <ToolButton
            title="撤销"
            disabled={disabledState || !state?.canUndo}
            onClick={() =>
              run((current) => current.chain().focus().undo().run())
            }
          >
            <Undo2 size={14} />
          </ToolButton>
          <ToolButton
            title="重做"
            disabled={disabledState || !state?.canRedo}
            onClick={() =>
              run((current) => current.chain().focus().redo().run())
            }
          >
            <Redo2 size={14} />
          </ToolButton>
        </div>
      </div>

      <EditorContent editor={editor} className="compose-editor-surface" />
    </div>
  )
})

interface TablePickerProps {
  disabled?: boolean
  onPick(rows: number, cols: number): void
}

/** 工具栏表格按钮：悬停选择行列，点击插入。 */
function TablePicker({
  disabled = false,
  onPick,
}: TablePickerProps): JSX.Element {
  const [open, setOpen] = useState(false)
  const [hover, setHover] = useState({ rows: 0, cols: 0 })
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDocumentMouseDown = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocumentMouseDown)
    return () =>
      document.removeEventListener('mousedown', onDocumentMouseDown)
  }, [open])

  return (
    <div className="editor-table-picker" ref={rootRef}>
      <ToolButton
        title="插入表格"
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <Table2 size={14} />
      </ToolButton>
      {open && (
        <div
          className="editor-table-grid"
          onMouseLeave={() => setHover({ rows: 0, cols: 0 })}
        >
          {Array.from({ length: 5 }, (_, row) =>
            Array.from({ length: 6 }, (_, col) => {
              const active = row < hover.rows && col < hover.cols
              return (
                <button
                  key={`${row}-${col}`}
                  type="button"
                  className={`editor-table-grid-cell${active ? ' is-active' : ''}`}
                  aria-label={`${row + 1} 行 ${col + 1} 列`}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() =>
                    setHover({ rows: row + 1, cols: col + 1 })
                  }
                  onClick={() => {
                    setOpen(false)
                    onPick(row + 1, col + 1)
                  }}
                />
              )
            }),
          )}
          <span className="editor-table-grid-label">
            {hover.rows > 0 ? `${hover.rows} × ${hover.cols}` : '选择行列'}
          </span>
        </div>
      )}
    </div>
  )
}

interface TextToolButtonProps {
  title: string
  disabled?: boolean
  onClick(): void
  children: ReactNode
}

function TextToolButton({
  title,
  disabled = false,
  onClick,
  children,
}: TextToolButtonProps): JSX.Element {
  return (
    <button
      type="button"
      className="editor-tool editor-tool-text"
      title={title}
      aria-label={title}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

interface ToolButtonProps {
  title: string
  active?: boolean
  disabled?: boolean
  onClick(): void
  children: ReactNode
}

function ToolButton({
  title,
  active = false,
  disabled = false,
  onClick,
  children,
}: ToolButtonProps): JSX.Element {
  return (
    <button
      type="button"
      className={`editor-tool${active ? ' is-active' : ''}`}
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      // 按下时不让编辑器失焦，保持选区。
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

const EDITOR_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])
function imageFilesOf(files: FileList | null | undefined): File[] {
  if (!files) return []
  return Array.from(files).filter(
    (file) => file.type === '' || /^image\//i.test(file.type),
  )
}

async function validateImageFile(
  file: File,
): Promise<{ dataUrl: string; bytes: number } | string> {
  if (file.size > MAX_EDITOR_IMAGE_BYTES) {
    return `单张图片不能超过 ${MAX_EDITOR_IMAGE_BYTES / 1024 / 1024}MB`
  }
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer())
  const detected = detectImageType(head)
  if (!detected || !EDITOR_IMAGE_TYPES.has(detected)) {
    return '只支持 PNG、JPEG、GIF、WebP 图片'
  }
  const declared = normalizeEditorImageType(file.type)
  if (declared && declared !== detected) return '图片内容与格式不符'
  return { dataUrl: await readFileAsDataUrl(file), bytes: file.size }
}

function normalizeEditorImageType(value: string): string {
  const type = value.trim().toLowerCase()
  return type === 'image/jpg' ? 'image/jpeg' : type
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

function detectImageType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

function editorImageBytes(html: string): number {
  let total = 0
  for (const match of html.matchAll(
    /src="data:image\/[^;]+;base64,([^"]+)"/gi,
  )) {
    total += Math.floor(((match[1]?.length ?? 0) * 3) / 4)
  }
  return total
}

/**
 * 粘贴 HTML 里的 data URL 图片同样受格式、单张与总量限制。
 * `usedBytes` 是编辑器已有图片的估算大小；超限图片直接移除并返回标记。
 */
function sanitizePastedImageHtml(
  html: string,
  usedBytes: number,
): { html: string; dropped: boolean } {
  if (!/data:image\//i.test(html)) return { html, dropped: false }
  const doc = new DOMParser().parseFromString('<div></div>', 'text/html')
  const container = doc.createElement('div')
  container.innerHTML = html
  let total = usedBytes
  let dropped = false
  for (const image of Array.from(container.querySelectorAll('img'))) {
    const src = image.getAttribute('src') ?? ''
    if (!/^data:image\//i.test(src)) continue
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(
      src,
    )
    const bytes = Math.floor(((match?.[2]?.length ?? 0) * 3) / 4)
    if (
      !match ||
      !EDITOR_IMAGE_TYPES.has(match[1]!.toLowerCase()) ||
      bytes > MAX_EDITOR_IMAGE_BYTES ||
      total + bytes > MAX_EDITOR_IMAGE_TOTAL_BYTES
    ) {
      image.remove()
      dropped = true
      continue
    }
    total += bytes
  }
  return { html: container.innerHTML, dropped }
}

function errorMessageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** input[type=color] 只接受 #rrggbb；把 rgb()/简写统一成可用值。 */
function normalizeColor(value: string | undefined, fallback: string): string {
  if (!value) return fallback
  if (/^#[0-9a-f]{6}$/i.test(value)) return value
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value)
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(value)
  if (rgb) {
    return `#${[rgb[1], rgb[2], rgb[3]]
      .map((part) => Number(part).toString(16).padStart(2, '0'))
      .join('')}`
  }
  return fallback
}
