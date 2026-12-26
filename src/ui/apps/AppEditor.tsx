import { useLayoutEffect, useRef, useState } from 'react'
import type { AppDraft, AppField, AppPage, AppRow, PageAction } from '../../contracts/apps'
import { Icon } from '../Icon'
import { Markdown } from './Markdown'
import {
  invalidField,
  newId,
  useAppDocument,
  type EditorProps,
  type DocumentModel,
} from './useAppDocument'
import './editor.css'

const today = () => {
  const d = new Date()
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}
const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const offset = (day: string, n: number) => {
  const value = new Date(`${day}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + n)
  return value.toISOString().slice(0, 10)
}

function DateBar({
  date,
  label,
  select,
  model,
  manage,
}: {
  date: string
  label: string
  select: (value: string) => void
  model: DocumentModel
  manage: () => void
}) {
  const { marks, saving, loading, refresh } = model
  const current = today()
  const min = '1000-01-01',
    max = '9999-11-30'
  const weekday = new Date(date).getUTCDay()
  const first = offset(date, -((weekday + 6) % 7))
  return (
    <div className="ae-calendar">
      <div className="ae-toolbar">
        <div className="ae-picker">
          <button
            className="quiet"
            aria-label="前一天"
            disabled={saving || date === min}
            onClick={() => select(offset(date, -1))}
          >
            <Icon name="back" size={16} />
          </button>
          <input
            aria-label={label}
            type="date"
            value={date}
            min={min}
            max={max}
            disabled={saving}
            onChange={(e) => {
              const { value, validity } = e.currentTarget
              if (value && validity.valid) select(value)
            }}
          />
          <button
            className="quiet"
            aria-label="后一天"
            disabled={saving || date === max}
            onClick={() => select(offset(date, 1))}
          >
            <Icon name="forward" size={16} />
          </button>
        </div>
        <button
          className="quiet"
          disabled={saving || current === date}
          onClick={() => select(current)}
        >
          今天
        </button>
        <button className="link ae-refresh" disabled={loading || saving} onClick={refresh}>
          <Icon name="refresh" size={15} />
          刷新
        </button>
        <button className="link" disabled={saving} onClick={manage}>
          <Icon name="settings" size={15} />
          应用权限
        </button>
      </div>
      <div className="ae-week" role="group" aria-label="本周日期">
        {Array.from({ length: 7 }, (_, i) => {
          const day = offset(first, i)
          const marked = marks?.includes(day)
          return (
            <button
              key={day}
              className="quiet"
              aria-label={day + (marked ? ' 已有内容' : '')}
              aria-current={day === date ? 'date' : undefined}
              title={day + (marked ? ' · 已有内容' : '')}
              disabled={saving || day < min || day > max}
              onClick={() => select(day)}
            >
              <span>{day === current ? '今天' : weekdays[(i + 1) % 7]}</span>
              <b>
                {day.slice(0, 7) !== date.slice(0, 7)
                  ? `${Number(day.slice(5, 7))}/${Number(day.slice(8))}`
                  : day.slice(8)}
              </b>
              {marked && <i />}
            </button>
          )
        })}
      </div>
      {!loading && !marks && model.remote && <small>日期标记暂不可用，不影响正文。</small>}
    </div>
  )
}

function Fields({
  page,
  list,
  comparison = false,
}: {
  page: AppPage
  list: AppRow[]
  comparison?: boolean
}) {
  return list.map((row, index) => (
    <article
      className="ae-reading"
      key={row[page.key]}
      data-row={comparison ? undefined : row[page.key]}
    >
      <span className="ae-number">{String(index + 1).padStart(2, '0')}</span>
      <div>
        {page.fields.map((field) => {
          const value = row[field.name]!
          if (field.format === 'markdown') return <Markdown key={field.name} source={value} />
          return field.role === 'title' ? (
            <h3 key={field.name}>{value}</h3>
          ) : (
            <p key={field.name}>{value}</p>
          )
        })}
      </div>
    </article>
  ))
}

function Input({
  field,
  value,
  update,
}: {
  field: AppField
  value: string
  update: (value: string) => void
}) {
  const Tag = field.multiline ? 'textarea' : 'input'
  const problem = invalidField(field, value)
  const [preview, setPreview] = useState(false)
  return (
    <div className="ae-field">
      <label>
        <span>
          {field.label}
          {field.required && <span aria-hidden="true"> *</span>}
        </span>
        <Tag
          aria-label={field.label}
          aria-invalid={!!problem}
          required={field.required}
          value={value}
          onChange={(e) => update(e.target.value)}
        />
        <small>
          {problem && <span>{problem} · </span>}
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

function EditList({
  page,
  draft,
  disabled,
  replace,
}: {
  page: AppPage
  draft: AppDraft
  disabled: boolean
  replace: (rows: AppRow[]) => void
}) {
  const { list } = draft
  const { key, operations, fields } = page
  const [undo, setUndo] = useState<AppRow[] | null>(null)
  const container = useRef<HTMLFieldSetElement>(null)
  const focusNew = useRef(false)
  useLayoutEffect(() => {
    if (focusNew.current) {
      container.current
        ?.querySelector<HTMLElement>('article:last-of-type :is(input,textarea)')
        ?.focus()
      focusNew.current = false
    }
  }, [list.length])
  function change(next: AppRow[]) {
    setUndo(null)
    replace(next)
  }
  function add() {
    focusNew.current = true
    change([...list, { [key]: newId(), ...Object.fromEntries(fields.map((f) => [f.name, ''])) }])
  }
  function move(i: number, step: number) {
    const next = [...list]
    next.splice(i + step, 0, ...next.splice(i, 1))
    change(next)
  }
  return (
    <fieldset className="ae-draft" ref={container} disabled={disabled} aria-label="编辑条目">
      {list.map((row, i) => (
        <article key={row[key]} data-row={row[key]} aria-label={`第 ${i + 1} 项`}>
          <div className="ae-row-tools">
            <span className="ae-number">{String(i + 1).padStart(2, '0')}</span>
            {operations.includes('move') && (
              <>
                <button className="link" onClick={() => move(i, -1)} disabled={i === 0}>
                  上移
                </button>
                <button
                  className="link"
                  onClick={() => move(i, 1)}
                  disabled={i === list.length - 1}
                >
                  下移
                </button>
              </>
            )}
            {operations.includes('remove') && (
              <button
                className="link ae-danger"
                onClick={() => {
                  setUndo(list)
                  replace(list.filter((r) => r !== row))
                }}
              >
                移除
              </button>
            )}
          </div>
          {fields.map((field) => (
            <Input
              field={field}
              key={field.name}
              value={row[field.name]!}
              update={(text) =>
                change(list.map((r) => (r === row ? { ...row, [field.name]: text } : r)))
              }
            />
          ))}
        </article>
      ))}
      <div className="ae-add">
        {operations.includes('add') && (
          <button className="quiet" disabled={list.length >= 100} onClick={add}>
            <Icon name="plus" size={15} />
            添加条目
          </button>
        )}
        {list.length >= 100 && <small>已达到 100 条上限</small>}
        {undo && (
          <button className="link" onClick={() => change(undo)}>
            撤销移除
          </button>
        )}
      </div>
    </fieldset>
  )
}

function LocalConfirm({
  title,
  message,
  approve,
  done,
}: {
  title: string
  message: string
  approve: string
  done: (confirmed: boolean) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog className="ae-confirm" aria-label={title} ref={dialog} onCancel={() => done(false)}>
      <h2>{title}</h2>
      <p>{message}</p>
      <div className="actions">
        <button className="quiet" onClick={() => done(false)}>
          取消
        </button>
        <button onClick={() => done(true)}>{approve}</button>
      </div>
    </dialog>
  )
}

function Sheet({ page, model }: { page: AppPage; model: DocumentModel }) {
  const {
    remote,
    readOnly,
    loading,
    saving,
    dirty,
    doc,
    draft,
    pending,
    running,
    readError,
    feedback,
    local,
    conflict,
    actions,
    enabled,
    act,
  } = model
  const edit = actions.find((a) => a.intent === 'edit')
  const [confirm, setConfirm] = useState<PageAction | 'ack' | null>(null)
  const list = page.readonly
    ? remote?.readonlyRows
    : readOnly
      ? doc?.list
      : (draft?.list ?? doc?.list)
  const generation = remote?.generation
  function choose(a: PageAction) {
    if (
      (a.intent === 'discard' && (dirty || a.destructive)) ||
      (a.intent === 'edit' && a.destructive)
    )
      setConfirm(a)
    else act(a)
  }
  return (
    <section className="ae-sheet" aria-label={page.section}>
      <div className="ae-heading">
        <h2>
          {page.section}
          {list && <span className="count">{list.length} 项</span>}
        </h2>
        <div className="ae-controls">
          {saving && <small aria-live="polite">正在处理…</small>}
          {actions.map((a) => (
            <button
              key={a.intent}
              data-intent={a.intent}
              disabled={!enabled(a)}
              className={
                a.intent === 'delete' ? 'link ae-danger' : a.priority === 'primary' ? '' : 'quiet'
              }
              onClick={() => choose(a)}
            >
              {a.label}
            </button>
          ))}
        </div>
      </div>
      {readError && (
        <div role="alert">
          {readError}
          {model.canRequest && (
            <button
              className="quiet"
              data-request-permission
              disabled={loading}
              onClick={model.requestPermission}
            >
              请求授权
            </button>
          )}
        </div>
      )}
      {model.marksUnavailable && <small>日期标记暂不可用，仍可按日期查看内容。</small>}
      {feedback && (
        <div role={feedback.error ? 'alert' : 'status'} data-app-notice={feedback.code}>
          {feedback.text}
        </div>
      )}
      {local && (
        <small
          className="ae-local"
          role={local.startsWith('尚未') ? 'alert' : undefined}
          data-local
        >
          {local}
          {draft && dirty ? ' · 未提交' : ''}
        </small>
      )}
      {readOnly && !page.readonly && (
        <aside>条目含未知字段，仅供阅读。{(draft || pending) && '本机编辑状态已保留。'}</aside>
      )}
      {running && (
        <div className="ae-progress" data-generation="running" aria-live="polite">
          {model.paused ? '已暂停自动刷新，请手动重试。' : '正在生成，完成后将自动刷新。'}
        </div>
      )}
      {generation?.status === 'failed' && (
        <div role="alert" data-generation="failed">
          生成失败{generation.reason ? `：${generation.reason}` : '。'}
          {doc ? ' 原有内容已保留。' : ''}
        </div>
      )}
      {!saving && (pending || conflict) && (
        <div className="ae-conflict" role="alert">
          <b>{pending ? '结果待核对' : '版本冲突 · 草稿已保留'}</b>
          <p>
            {pending
              ? '操作可能已完成。请核对服务器内容，系统不会重复提交。'
              : '另一端更新了这一天的内容。请先复制需要保留的更改，再放弃旧草稿，重新编辑。'}
          </p>
          <details>
            <summary>查看服务器内容</summary>
            {doc?.list.length ? (
              <Fields page={page} list={doc.list} comparison />
            ) : (
              <p>{doc ? '已保存空列表' : '服务器没有此文档'}</p>
            )}
          </details>
          {pending && (
            <button
              className="quiet"
              disabled={readOnly || !!readError || loading}
              onClick={() => setConfirm('ack')}
            >
              已核对结果
            </button>
          )}
        </div>
      )}
      {remote ? (
        <>
          {draft && !readOnly ? (
            <EditList
              page={page}
              draft={draft}
              disabled={saving || !!pending}
              replace={model.replace}
            />
          ) : list?.length ? (
            <Fields page={page} list={list} />
          ) : (
            <div className="ae-empty">
              <Icon name="empty" size={30} />
              <b>{doc ? '已保存空列表' : '这一天还没有内容'}</b>
              {!pending && edit && <small>点击「{edit.label}」添加条目</small>}
            </div>
          )}
        </>
      ) : (
        loading && (
          <div className="ae-empty" aria-live="polite">
            正在读取…
          </div>
        )
      )}
      {confirm && (
        <LocalConfirm
          title={
            confirm === 'ack'
              ? '结束结果核对？'
              : confirm.intent === 'discard'
                ? '放弃本机草稿？'
                : confirm.label
          }
          message={
            confirm === 'ack'
              ? '确认已检查本次操作的结果。只清除待确认状态，保留现有草稿，不再提交请求。'
              : confirm.intent === 'discard'
                ? '尚未提交的修改将丢失，服务器内容不会改变。'
                : '该操作可能更改已有内容。'
          }
          approve={
            confirm === 'ack'
              ? '确认已核对'
              : confirm.intent === 'discard'
                ? '放弃更改'
                : '确认操作'
          }
          done={(confirmed) => {
            setConfirm(null)
            if (confirmed) {
              if (confirm === 'ack') model.acknowledge()
              else act(confirm)
            }
          }}
        />
      )}
    </section>
  )
}

function Day({
  props,
  date,
  select,
}: {
  props: EditorProps
  date: string
  select: (date: string) => void
}) {
  const model = useAppDocument(props, date)
  const { page } = props.view
  return (
    <div className="app-editor">
      {page.title !== props.view.app.name && <h2>{page.title}</h2>}
      <DateBar
        date={date}
        label={page.dateLabel}
        select={(d) => {
          if (d !== date && model.leave()) select(d)
        }}
        model={model}
        manage={props.manage}
      />
      <Sheet page={page} model={model} />
    </div>
  )
}

export function AppEditor(props: EditorProps) {
  const [date, setDate] = useState(today)
  return <Day key={props.view.ticket + date} props={props} date={date} select={setDate} />
}
