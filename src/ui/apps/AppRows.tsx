import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { AppDraft, AppField, AppPage, AppRow } from '../../contracts/apps'
import { Icon } from '../Icon'
import { Markdown } from './Markdown'
import { invalidField, newRow } from './useAppDocument'

function NumberLabel({ index }: { index: number }) {
  return <span className="ae-number">{String(index + 1).padStart(2, '0')}</span>
}

function TextFields({ page, row }: { page: AppPage; row: AppRow }) {
  return (
    <div className="ae-text">
      {page.fields.map((field) => {
        const text = row[field.name]!
        if (!text) return null
        if (field.format === 'markdown') return <Markdown key={field.name} source={text} />
        return field.role === 'title' ? (
          <h3 key={field.name}>{text}</h3>
        ) : (
          <p key={field.name}>{text}</p>
        )
      })}
    </div>
  )
}

function Input({
  field,
  value,
  update,
  single,
}: {
  field: AppField
  value: string
  update: (text: string) => void
  single: boolean
}) {
  const Tag = field.multiline ? 'textarea' : 'input'
  const problem = invalidField(field, value)
  const [preview, setPreview] = useState(false)
  const [touched, setTouched] = useState(false)
  return (
    <div className="ae-field">
      <label>
        {!single && (
          <span>
            {field.label}
            {field.required && <span aria-hidden="true"> *</span>}
          </span>
        )}
        <Tag
          aria-label={field.label}
          placeholder={field.label}
          aria-invalid={!!problem}
          required={field.required}
          value={value}
          {...(field.multiline && { rows: single ? 1 : 3 })}
          onBlur={() => setTouched(true)}
          onChange={(e) => update(e.target.value)}
        />
        <small>
          {problem && (touched || !!value) && <span>{problem} · </span>}
          {[...value].length} / {field.maxChars}
        </small>
      </label>
      {field.format === 'markdown' && (
        <details className="ae-preview" onToggle={(event) => setPreview(event.currentTarget.open)}>
          <summary>预览正文</summary>
          {preview && <Markdown source={value} />}
        </details>
      )}
    </div>
  )
}

function ReadRow({
  page,
  row,
  index,
  edit,
  comparison = false,
}: {
  page: AppPage
  row: AppRow
  index: number
  edit?: ((id: string) => void) | undefined
  comparison?: boolean
}) {
  const label = page.actions.find((a) => a.intent === 'edit')?.label
  return (
    <article
      className="ae-reading"
      data-row={comparison ? undefined : row[page.key]}
      data-editable={edit ? true : undefined}
      onClick={(e) => {
        if (!edit || !window.getSelection()?.isCollapsed || (e.target as Element).closest('button'))
          return
        edit(row[page.key]!)
      }}
    >
      <NumberLabel index={index} />
      <TextFields page={page} row={row} />
      {edit && (
        <button
          className="ae-edit-row"
          aria-label={`${label}第 ${index + 1} 项`}
          onClick={() => edit(row[page.key]!)}
        >
          {label}
        </button>
      )}
    </article>
  )
}

export function Fields({
  page,
  list,
  comparison,
  edit,
}: {
  page: AppPage
  list: AppRow[]
  comparison?: boolean
  edit?: ((id: string) => void) | undefined
}) {
  return list.map((row, index) => (
    <ReadRow
      key={row[page.key]}
      page={page}
      row={row}
      index={index}
      comparison={!!comparison}
      edit={comparison ? undefined : edit}
    />
  ))
}

export function AddRow({
  add,
  disabled,
  page,
}: {
  add: () => void
  disabled: boolean
  page: AppPage
}) {
  const field = page.fields.length === 1 ? page.fields[0]?.label : null
  return (
    <button className="ae-new" disabled={disabled} onClick={add}>
      <Icon name="plus" size={16} />
      {field && [...field].length <= 6 ? `添加${field}` : '新增一项'}
    </button>
  )
}

export function EditList({
  page,
  draft,
  disabled,
  replace,
  start,
}: {
  page: AppPage
  draft: AppDraft
  disabled: boolean
  replace: (rows: AppRow[]) => void
  start: string | null
}) {
  const { list } = draft
  const { key, operations, fields } = page
  const canMove = operations.includes('move') && list.length > 1
  const canAdd = operations.includes('add')
  const full = list.length >= 100
  const [selected, setSelected] = useState(() =>
    start === 'tail'
      ? list.at(-1)?.[key]
      : (list.find((row) => row[key] === start)?.[key] ?? list[0]?.[key]),
  )
  const [undo, setUndo] = useState<{ row: AppRow; index: number } | null>(null)
  const [over, setOver] = useState<number | null>(null)
  const drag = useRef<number | null>(null)
  const container = useRef<HTMLFieldSetElement>(null)
  useLayoutEffect(() => {
    container.current?.querySelector<HTMLElement>('[data-editing] :is(input,textarea)')?.focus()
  }, [selected])

  function add() {
    if (disabled || !canAdd || full) return
    const next = newRow(page)
    replace([...list, next])
    setSelected(next[key])
  }
  function move(index: number, to: number) {
    if (disabled || !canMove || to < 0 || to >= list.length || index === to) return
    const next = [...list]
    next.splice(to, 0, ...next.splice(index, 1))
    replace(next)
  }
  function remove(row: AppRow, index: number) {
    if (disabled || !operations.includes('remove')) return
    setUndo({ row, index })
    const next = list.filter((r) => r !== row)
    if (row[key] === selected) setSelected((next[index] ?? next[index - 1])?.[key])
    replace(next)
  }
  function restore() {
    if (disabled || !undo || full) return
    // Keep changes made to other items since the removal.
    const next = [...list]
    next.splice(undo.index, 0, undo.row)
    replace(next)
    setSelected(undo.row[key])
    setUndo(null)
  }
  function keyAction(e: KeyboardEvent, index: number) {
    if (disabled || e.nativeEvent.isComposing || e.repeat) return
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && canAdd) {
      e.preventDefault()
      add()
    }
    if (e.altKey && canMove && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault()
      move(index, index + (e.key === 'ArrowUp' ? -1 : 1))
    }
  }
  function endDrag() {
    drag.current = null
    setOver(null)
  }
  return (
    <fieldset className="ae-draft" ref={container} disabled={disabled} aria-label="编辑条目">
      {list.map((row, i) => {
        const active = row[key] === selected
        const invalid = !active && fields.find((field) => invalidField(field, row[field.name]!))
        return (
          <article
            key={row[key]}
            data-row={row[key]}
            data-editing={active || undefined}
            aria-label={`第 ${i + 1} 项`}
            data-drop={
              over === i && drag.current !== null && drag.current !== i
                ? drag.current > i
                  ? 'above'
                  : 'below'
                : undefined
            }
            onDragOver={(e) => {
              if (disabled || drag.current === null) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              setOver(i)
            }}
            onDrop={(e) => {
              if (drag.current === null) return
              e.preventDefault()
              move(drag.current, i)
              endDrag()
            }}
            onClick={(e) => {
              if (
                !active &&
                !disabled &&
                window.getSelection()?.isCollapsed &&
                !(e.target as Element).closest('button,[draggable=true]')
              )
                setSelected(row[key])
            }}
          >
            <div className="ae-leading">
              <NumberLabel index={i} />
              {canMove && !disabled && (
                <span
                  className="ae-grip"
                  draggable
                  title="拖动调整顺序"
                  aria-hidden="true"
                  onDragStart={(e) => {
                    drag.current = i
                    e.dataTransfer.effectAllowed = 'move'
                    // Never put the document, item key, or text in the OS drag payload.
                    e.dataTransfer.setData('application/x-ear-item', 'move')
                  }}
                  onDragEnd={endDrag}
                >
                  <Icon name="grip" size={17} />
                </span>
              )}
            </div>
            {active ? (
              <div className="ae-inputs" onKeyDown={(e) => keyAction(e, i)}>
                {fields.map((field) => (
                  <Input
                    field={field}
                    key={field.name}
                    value={row[field.name]!}
                    single={fields.length === 1}
                    update={(text) =>
                      replace(list.map((r) => (r === row ? { ...row, [field.name]: text } : r)))
                    }
                  />
                ))}
              </div>
            ) : (
              <div className="ae-summary">
                <TextFields page={page} row={row} />
                {invalid && (
                  <small>
                    {invalid.label} · {invalidField(invalid, row[invalid.name]!)}
                  </small>
                )}
              </div>
            )}
            <div className="ae-row-tools">
              {!active && (
                <button
                  className="ae-edit-row"
                  aria-label={`编辑第 ${i + 1} 项`}
                  onClick={() => setSelected(row[key])}
                >
                  编辑
                </button>
              )}
              {canMove && (
                <>
                  <button
                    aria-label="上移"
                    title="上移（Alt + ↑）"
                    disabled={i === 0}
                    onClick={() => move(i, i - 1)}
                  >
                    <Icon name="arrowUp" size={15} />
                  </button>
                  <button
                    aria-label="下移"
                    title="下移（Alt + ↓）"
                    disabled={i === list.length - 1}
                    onClick={() => move(i, i + 1)}
                  >
                    <Icon name="arrowDown" size={15} />
                  </button>
                </>
              )}
              {operations.includes('remove') && (
                <button
                  className="ae-danger"
                  aria-label="移除"
                  title="移除条目"
                  onClick={() => remove(row, i)}
                >
                  <Icon name="trash" size={15} />
                </button>
              )}
            </div>
          </article>
        )
      })}
      <div className="ae-add">
        {canAdd && <AddRow page={page} add={add} disabled={full} />}
        {full && <small>已达到 100 条上限</small>}
        {undo && (
          <button className="link" disabled={full} onClick={restore}>
            撤销移除
          </button>
        )}
        {canAdd && !full && !disabled && (
          <small className="ae-shortcut">
            {navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl'} + Enter 新增
          </small>
        )}
      </div>
    </fieldset>
  )
}
