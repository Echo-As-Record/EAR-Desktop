import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppPage, PageAction } from '../../contracts/apps'
import { Icon } from '../Icon'
import { AppCalendar, today } from './AppCalendar'
import { AddRow, EditList, Fields } from './AppRows'
import { useAppDocument, type EditorProps, type DocumentModel } from './useAppDocument'
import './editor.css'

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

const inMenu = (action: PageAction) =>
  action.intent === 'delete' || (action.intent === 'generate' && action.priority === 'secondary')

function AppActions({ model, manage }: { model: DocumentModel; manage: () => void }) {
  const id = useId()
  const menu = useRef<HTMLDivElement>(null)
  const host = document.getElementById('page-actions')
  function close() {
    menu.current?.hidePopover()
  }
  const tools = (
    <div className="ae-app-actions">
      <button
        aria-label="刷新"
        title="刷新"
        disabled={model.loading || model.saving}
        onClick={model.refresh}
      >
        <Icon name="refresh" size={16} />
      </button>
      <button
        aria-label="更多操作"
        title="更多操作"
        popoverTarget={id}
        className="ae-more"
        disabled={model.saving}
      >
        <Icon name="more" size={18} />
      </button>
      <div id={id} ref={menu} className="ae-menu" popover="auto" role="group" aria-label="应用操作">
        <button
          disabled={model.saving}
          onClick={() => {
            close()
            manage()
          }}
        >
          <Icon name="settings" size={16} />
          应用权限
        </button>
        {model.actions.filter(inMenu).map((action) => (
          <button
            key={action.intent}
            data-intent={action.intent}
            disabled={!model.enabled(action)}
            className={action.intent === 'delete' ? 'ae-danger' : ''}
            onClick={() => {
              close()
              model.act(action)
            }}
          >
            <Icon name={action.intent === 'delete' ? 'trash' : 'enter'} size={16} />
            {action.label}
          </button>
        ))}
      </div>
    </div>
  )
  return host ? createPortal(tools, host) : tools
}

function Notices({ model }: { model: DocumentModel }) {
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
  } = model
  const generation = remote?.generation
  return (
    <>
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
      {readOnly && remote && !('readonlyRows' in remote) && (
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
      {saving && <small aria-live="polite">正在处理…</small>}
    </>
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
    readError,
    conflict,
    actions,
    enabled,
    act,
  } = model
  const edit = actions.find((a) => a.intent === 'edit')
  const [confirm, setConfirm] = useState<PageAction | 'ack' | null>(null)
  const [start, setStart] = useState<string | null>(null)
  const list = page.readonly
    ? remote?.readonlyRows
    : readOnly
      ? doc?.list
      : (draft?.list ?? doc?.list)
  const inline = edit && !edit.destructive && enabled(edit) ? edit : null
  function begin(id: string) {
    if (!inline) return
    setStart(id)
    act(inline, id === 'tail')
  }
  function choose(a: PageAction) {
    if (a.intent === 'edit') setStart(null)
    if (
      (a.intent === 'discard' && (dirty || a.destructive)) ||
      (a.intent === 'edit' && a.destructive)
    )
      setConfirm(a)
    else act(a)
  }
  const add = inline && page.operations.includes('add') && (
    <AddRow add={() => begin('tail')} disabled={(list?.length ?? 0) >= 100} />
  )
  return (
    <section className="ae-sheet" aria-label={page.section}>
      <div className="ae-heading">
        <h2>
          {page.section}
          {list && <span>{list.length} 项</span>}
        </h2>
        <div className="ae-controls">
          {actions
            .filter((a) => !inMenu(a))
            .map((a) => (
              <button
                key={a.intent}
                data-intent={a.intent}
                disabled={!enabled(a)}
                className={
                  a.intent === 'discard' ? 'link' : a.priority === 'primary' ? '' : 'quiet'
                }
                onClick={() => choose(a)}
              >
                {a.label}
              </button>
            ))}
        </div>
      </div>
      <Notices model={model} />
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
        draft && !readOnly ? (
          <EditList
            page={page}
            draft={draft}
            disabled={saving || !!pending}
            replace={model.replace}
            start={start}
          />
        ) : list?.length ? (
          <>
            <Fields page={page} list={list} edit={inline ? begin : undefined} />
            {add && <div className="ae-add">{add}</div>}
          </>
        ) : (
          <div className="ae-empty">
            <Icon name="calendar" size={28} />
            <b>{doc ? '已保存空列表' : '这一天还没有内容'}</b>
            {add}
          </div>
        )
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
            if (!confirmed) return
            if (confirm === 'ack') model.acknowledge()
            else act(confirm)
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
      <AppActions model={model} manage={props.manage} />
      {page.title !== props.view.app.name && <h2>{page.title}</h2>}
      <AppCalendar
        date={date}
        label={page.dateLabel}
        select={(d) => {
          if (d !== date && model.leave()) select(d)
        }}
        model={model}
      />
      <Sheet page={page} model={model} />
    </div>
  )
}

export function AppEditor(props: EditorProps) {
  const [date, setDate] = useState(today)
  return <Day key={props.view.ticket + date} props={props} date={date} select={setDate} />
}
