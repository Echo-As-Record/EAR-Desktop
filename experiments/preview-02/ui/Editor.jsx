import { useState } from 'react'
import { Markdown } from '../markdown/Markdown.jsx'
import { newId, read } from '../shared/binding.mjs'
import { useDocument, validText } from './useDocument.jsx'

function Calendar({ date, marks, label, select, disabled }) {
  const [y, m, day] = date.split('-').map(Number)
  const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7
  const size = new Date(y, m, 0).getDate()
  const pad = (n) => String(n).padStart(2, '0')
  function move(step) {
    const d = new Date(y, m - 1 + step, 1)
    select(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`)
  }
  return (
    <section className="calendar" aria-label={label}>
      <div className="bar">
        <button
          aria-label="上月"
          disabled={disabled || (m === 1 && y <= 1000)}
          onClick={() => move(-1)}
        >
          ‹
        </button>
        <strong>
          {y} 年 {m} 月
        </strong>
        <button
          aria-label="下月"
          disabled={disabled || (m === 12 && y >= 9999)}
          onClick={() => move(1)}
        >
          ›
        </button>
      </div>
      <div className="grid">
        {[...'一二三四五六日'].map((d) => (
          <small key={d}>{d}</small>
        ))}
        {Array.from({ length: offset }, (_, i) => (
          <span key={-i - 1} />
        ))}
        {Array.from({ length: size }, (_, i) => {
          const d = `${y}-${pad(m)}-${pad(i + 1)}`
          const marked = marks.includes(d)
          return (
            <button
              key={d}
              disabled={disabled}
              aria-label={d + (marked ? ' 已保存' : '')}
              aria-current={day === i + 1 ? 'date' : undefined}
              className={marked ? 'marked' : ''}
              onClick={() => select(d)}
            >
              {i + 1}
            </button>
          )
        })}
      </div>
      <input
        aria-label={label}
        type="date"
        disabled={disabled}
        min="1000-01-01"
        max="9999-12-31"
        value={date}
        onChange={(e) => {
          if (e.target.validity.valid && /^\d{4}-\d\d-\d\d$/.test(e.target.value))
            select(e.target.value)
        }}
      />
      <small>日期下方的圆点表示已有内容</small>
    </section>
  )
}

function TextField({ field, value, change, markdown }) {
  const Tag = field.multiline ? 'textarea' : 'input'
  return (
    <>
      <label>
        {field.label}
        <Tag
          aria-label={field.label}
          aria-invalid={!validText(field, value)}
          required={field.required}
          value={value}
          onChange={(e) => change(e.target.value)}
        />
        <small>
          {[...value].length} / {field.max_chars} {field.required ? '· 必填' : ''}
        </small>
      </label>
      {markdown && (
        <details className="md-preview">
          <summary>预览正文</summary>
          <Markdown source={value} />
        </details>
      )}
    </>
  )
}

function Draft({ model }) {
  const {
    layout: { key, names, layout },
    draft,
    replace,
    readOnly,
    pending,
    saving,
  } = model
  const [undo, setUndo] = useState(null)
  const list = draft.list
  function rows(next) {
    replace(next)
    setUndo(null)
  }
  function move(from, to) {
    const next = [...list]
    next.splice(to, 0, ...next.splice(from, 1))
    rows(next)
  }
  return (
    <fieldset disabled={saving || !!pending || readOnly} aria-label="编辑条目">
      {list.map((row, i) => (
        <article key={row[key]} data-row={row[key]} aria-label={`第 ${i + 1} 项`}>
          <div className="bar">
            <b>#{i + 1}</b>
            <div className="row-actions">
              {layout.operations.includes('move') && (
                <>
                  <button disabled={!i} onClick={() => move(i, i - 1)}>
                    上移
                  </button>
                  <button disabled={i === list.length - 1} onClick={() => move(i, i + 1)}>
                    下移
                  </button>
                </>
              )}
              {layout.operations.includes('remove') && (
                <button
                  className="warn"
                  onClick={() => {
                    rows(list.filter((r) => r !== row))
                    setUndo(list)
                  }}
                >
                  移除
                </button>
              )}
            </div>
          </div>
          {layout.edit.map((field) => {
            const name = field.bind.split('.')[1]
            return (
              <TextField
                key={name}
                field={field}
                value={row[name]}
                markdown={layout.read.some(
                  (node) => node.bind === field.bind && node.format === 'markdown',
                )}
                change={(text) => rows(list.map((r) => (r === row ? { ...row, [name]: text } : r)))}
              />
            )
          })}
        </article>
      ))}
      <div className="actions">
        {layout.operations.includes('add') && (
          <button
            onClick={() =>
              rows([...list, { [key]: newId(), ...Object.fromEntries(names.map((k) => [k, ''])) }])
            }
          >
            添加条目
          </button>
        )}
        {undo && <button onClick={() => rows(undo)}>撤销移除</button>}
      </div>
    </fieldset>
  )
}

function Reading({ model }) {
  const {
    doc,
    layout: { key, field, layout },
  } = model
  if (!doc) return <div className="blank">这一天还没有内容</div>
  if (!doc[field].length) return <p>已保存空列表</p>
  return doc[field].map((row, i) => (
    <article className="reading" key={row[key]} data-row={row[key]}>
      <span>{String(i + 1).padStart(2, '0')}</span>
      <div>
        {layout.read.map((f) => {
          const value = read({ item: row }, f.bind)
          if (f.format === 'markdown') return <Markdown key={f.bind} source={value} />
          const Tag = f.role === 'title' ? 'h3' : 'p'
          return <Tag key={f.bind}>{value}</Tag>
        })}
      </div>
    </article>
  ))
}

function Toolbar({ model }) {
  const {
    actions,
    enabled,
    act,
    pending,
    retry,
    saving,
    readOnly,
    draft,
    localStatus,
    dirty,
    conflict,
    doc,
    layout: { key, field, names },
  } = model
  return (
    <>
      <div className="actions">
        {actions.map((a) => (
          <button
            key={a.id}
            data-intent={a.intent}
            disabled={!enabled(a)}
            className={a.destructive ? 'warn' : a.priority === 'primary' ? 'primary' : ''}
            onClick={() => act(a)}
          >
            {a.label}
          </button>
        ))}
        {pending && !saving && !readOnly && <button onClick={retry}>重试原请求</button>}
      </div>
      {draft && (
        <p data-local="true" className="tip">
          {localStatus}
          {dirty ? ' · 未提交' : ''}
        </p>
      )}
      {(conflict || (pending && !saving)) && (
        <div role="alert">
          {pending ? '原请求结果待核对' : '版本冲突 · 草稿已保留'}
          <details>
            <summary>查看服务器内容</summary>
            {doc
              ? doc[field].map((row) => (
                  <p key={row[key]}>{names.map((k) => row[k]).join(' · ')}</p>
                ))
              : '服务器已无此文档'}
          </details>
        </div>
      )}
    </>
  )
}

export function Editor(props) {
  const {
    date,
    selectDate,
    access,
    canLeave,
    selection: { mod, page },
  } = props
  const model = useDocument(props)
  const {
    marks,
    server,
    running,
    generation,
    draft,
    error,
    notice,
    paused,
    saving,
    readOnly,
    refresh,
  } = model
  return (
    <div className="split">
      <div className="side">
        <Calendar
          date={date}
          marks={marks}
          select={(day) => {
            if (canLeave.current()) selectDate(day)
          }}
          disabled={saving}
          label={page.filters[0].label}
        />
        <button className="subtle" onClick={access}>
          应用权限
        </button>
        <small>
          {mod.app_revision} · {mod.granted_permissions.length} 项授权
        </small>
      </div>
      <section className="sheet">
        <div className="bar">
          <div>
            <small>{date}</small>
            <h2>{page.content[0].title}</h2>
          </div>
          <button disabled={saving} onClick={refresh}>
            刷新
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {readOnly && <p role="alert">条目含未知字段，仅供阅读，请更新页面描述。</p>}
        {paused ? (
          <p role="alert">已暂停自动刷新，请手动重试。</p>
        ) : (
          running && (
            <p className="tip" aria-live="polite">
              正在生成，旧内容仍可编辑
            </p>
          )
        )}
        {generation?.status === 'failed' && <p role="alert">生成失败，原有内容保留</p>}
        {server ? (
          <>
            <Toolbar model={model} />
            {draft ? <Draft model={model} /> : <Reading model={model} />}
          </>
        ) : (
          !error && <p>读取中…</p>
        )}
      </section>
    </div>
  )
}
