import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test'

// Only the main process of the isolated test entry has this driver. Nothing
// here requires a network connection, a live installation or a real account.
type Driver = { events: string[]; choices: number[]; fault: string }
const report = '个人日报'
const rehearsal = '排练曲单'
const daylist = '随手清单'
const daylistId = 'example.daylist.main'
const stats = '每日记录统计（UTC）'
const statsId = 'example.record_count.main'
const reportId = 'ear.daily_report.main'
const day = '2026-12-21'

async function events(app: ElectronApplication) {
  return app.evaluate(
    () => (globalThis as typeof globalThis & { appsProbe: Driver }).appsProbe.events,
  )
}

async function arrange(
  app: ElectronApplication,
  choices: number[] = [],
  fault: '' | 'revision' | 'policy' | 'extended' | 'disabled' | 'offline-conflict' = '',
) {
  await app.evaluate(
    (_, options) => {
      const probe = (globalThis as typeof globalThis & { appsProbe: Driver }).appsProbe
      probe.choices = options.choices
      probe.fault = options.fault
      probe.events.length = 0
    },
    { choices, fault },
  )
}

async function launch(run: (page: Page, app: ElectronApplication) => Promise<void>) {
  const app = await electron.launch({
    args: [
      '--user-data-dir=' + test.info().outputPath('apps-profile'),
      'tests/fixtures/desktop.mjs',
    ],
    env: { ...process.env, EAR_FAKE_STATE: 'apps' },
  })
  try {
    const page = await app.firstWindow()
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('密码', { exact: true }).fill('synthetic-only')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByRole('button', { name: '添加应用', exact: true })).toBeVisible()
    await run(page, app)
  } finally {
    await app.close()
  }
}

function controls(page: Page) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const card = (name: string) => page.getByRole('article').filter({ hasText: name })
  const manage = (name: string, action: string) =>
    card(name).getByRole('button', { name: action, exact: true })
  const intent = (slot: string) => page.locator(`[data-intent="${slot}"]`)
  const rows = page.locator('article[data-row]')
  const add = async (name: string) => {
    await manage(name, '添加到侧栏').click()
    await expect(manage(name, '打开')).toBeVisible()
    await expect(button(name)).toBeEnabled()
  }
  const open = async (name: string, label = '选择日期') => {
    await button(name).click()
    await button('打开月历').click()
    const date = page.getByLabel(label, { exact: true })
    await expect(date).toBeEnabled()
    await date.fill(day)
    await button('前往').click()
    await expect(page.locator('.ae-week [aria-current="date"]')).toHaveAttribute('data-date', day)
    await expect(page.locator('.ae-sheet [data-intent]').first()).toBeVisible()
  }
  const save = async () => {
    await intent('save').click()
    await expect(intent('edit')).toBeEnabled()
    await expect(page.locator('[data-app-notice="save"]')).toContainText('已保存')
  }
  const draftSaved = () => expect(page.locator('[data-local]')).toContainText('本机草稿已保存')
  const keys = () => rows.evaluateAll((list) => list.map((node) => node.getAttribute('data-row')))
  return { button, manage, open, add, save, intent, rows, draftSaved, keys }
}

async function snapshot(page: Page, name: string) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true)
  if (process.env.EAR_UI_PREVIEW === '1')
    await page.screenshot({
      path: `.cache/ui-check/apps-${name}.png`,
      scale: 'css',
      animations: 'disabled',
    })
}

test('应用目录只显示应用；两份声明通过同一编辑器创建、重排、重读并按模块隔离草稿', async () => {
  await launch(async (page, app) => {
    const { button, manage, open, add, save, intent, rows, draftSaved, keys } = controls(page)
    await page.emulateMedia({ colorScheme: 'light' })
    await button('添加应用').click()
    await expect(manage(report, '添加到侧栏')).toBeVisible()
    await expect(manage(rehearsal, '添加到侧栏')).toBeVisible()
    await expect(page.getByText('测试处理器')).toHaveCount(0)
    await expect(button(report)).toHaveCount(0)
    await snapshot(page, 'catalog')
    const search = page.getByRole('searchbox', { name: '搜索应用' })
    await search.fill(daylist)
    await expect(manage(daylist, '添加到侧栏')).toBeVisible()
    await expect(manage(report, '添加到侧栏')).toHaveCount(0)
    await search.clear()
    await add(report)
    await add(rehearsal)
    const log = await events(app)
    expect(log.filter((s) => s.startsWith('access:'))).toEqual([
      `access:${reportId}:none`,
      'access:demo.setlist.main:none',
    ])
    expect(log.some((s) => s.startsWith('confirm:'))).toBe(false)

    for (const f of [
      {
        name: report,
        edit: '编写',
        save: '保存',
        title: '标题',
        body: '正文',
        variant: 'desktop',
        texts: ['演示准备', '完成客户端评审'],
        note: '回顾 **界面交互** 与草稿恢复。',
      },
      {
        name: rehearsal,
        edit: '编排',
        save: '保存曲单',
        title: '曲名',
        body: '排练提示',
        variant: 'default',
        texts: ['序章', '归途'],
        note: '第二段保持 **平稳**，注意过渡。',
      },
    ]) {
      await open(f.name)
      expect(await events(app)).toContain(`page:${f.variant}`)
      await expect(intent('generate')).toHaveCount(f.name === report ? 1 : 0)
      await button(f.edit).click()
      for (const [i, title] of f.texts.entries()) {
        await button('新增一项').click()
        await expect(button(f.save)).toBeDisabled()
        await rows.nth(i).getByLabel(f.title, { exact: true }).fill(title)
        await rows
          .nth(i)
          .getByLabel(f.body, { exact: true })
          .fill(i === 0 ? f.note : '合成演示内容')
      }
      await draftSaved()
      const original = await keys()
      expect(new Set(original).size).toBe(2)
      await save()
      await expect(rows).toHaveCount(2)
      expect(await keys()).toEqual(original)
      if (f.name === report)
        await expect(rows.first().locator('strong').filter({ hasText: '界面交互' })).toBeVisible()
      else await expect(rows.first()).toContainText(f.note)
      await button(f.edit).click()
      await rows.last().getByRole('button', { name: '上移', exact: true }).press('Enter')
      await draftSaved()
      await save()
      await button('资料库').click()
      await open(f.name)
      await expect(rows).toHaveCount(2)
      expect(await keys()).toEqual(original.reverse())
      await expect(rows.first()).toContainText(f.texts[1]!)
      await snapshot(page, f.variant)
    }
    await open(report)
    await intent('edit').click()
    await rows.first().getByLabel('正文', { exact: true }).fill('仅日报保留的合成草稿')
    await draftSaved()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(800, 640))
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(800)
    await page.emulateMedia({ colorScheme: 'dark' })
    await snapshot(page, 'narrow')
    await open(rehearsal)
    await expect(rows.first()).toContainText('归途')
    await expect(page.locator('body')).not.toContainText('仅日报保留的合成草稿')
    await open(report)
    await expect(rows.first().getByLabel('正文', { exact: true })).toHaveValue(
      '仅日报保留的合成草稿',
    )
    await expect(page.getByText(/已恢复本机草稿/)).toBeVisible()
    expect((await events(app)).filter((s) => s.startsWith('save:'))).toHaveLength(4)
    await arrange(app, [], 'revision')
    await intent('save').click()
    await expect(page.getByText(/其他设备有更新/).first()).toBeVisible()
    await expect(intent('save')).toBeDisabled()
    await expect(rows.first().getByLabel('正文', { exact: true })).toHaveValue(
      '仅日报保留的合成草稿',
    )
    await page.getByText('对比最新内容', { exact: true }).click()
    await expect(page.getByText(/另一端的合成修订/).first()).toBeVisible()
    expect(
      (await events(app)).filter((s) => s.startsWith('save:') || s.startsWith('conflict:')),
    ).toEqual([`save:${reportId}`, 'conflict:revision'])
    await snapshot(page, 'conflict')
  })
})

test('主动生成才询问全部记录；拒绝或授予均不代为重发，移除撤权而不删除文档', async () => {
  await launch(async (page, app) => {
    const { button, manage, open, add, save, intent, rows } = controls(page)
    await button('添加应用').click()
    await add(report)
    await open(report)
    await intent('edit').click()
    await button('新增一项').click()
    await rows.first().getByLabel('标题', { exact: true }).fill('无额外授权的手写日报')
    await save()
    for (const answer of [0, 1]) {
      await arrange(app, [1, answer])
      await button('更多操作').click()
      await intent('generate').click()
      const expected = `confirm:records:${answer}`
      await expect.poll(() => events(app)).toContain(expected)
      if (answer) await expect.poll(() => events(app)).toContain(`access:${reportId}:records.read`)
      const notice = answer ? 'app-granted' : 'app-permission'
      await expect(page.locator(`[data-app-notice="${notice}"]`)).toBeVisible()
      await expect(intent('generate')).toBeEnabled()
      const log = await events(app)
      const denied = log.indexOf('denied:403')
      expect(denied).toBeGreaterThan(log.indexOf(`generate:${reportId}`))
      expect(log.indexOf(expected, denied + 1)).toBeGreaterThan(denied)
      expect(log.slice(denied + 1, log.indexOf(expected, denied + 1)).includes('catalog')).toBe(
        true,
      )
      expect(log.filter((s) => s.startsWith('generate:'))).toHaveLength(1)
      expect(log.filter((s) => s.startsWith('access:'))).toHaveLength(answer)
      await expect(rows.first()).toContainText('无额外授权的手写日报')
    }
    await arrange(app, [1])
    await button('更多操作').click()
    await intent('generate').click()
    await expect.poll(() => events(app)).toContain('accepted:202')
    await expect(page.locator('[data-app-notice="generate"]')).toBeVisible()
    const after = await events(app)
    expect(after.slice(after.indexOf('accepted:202') + 1)).toContain(`load:${reportId}`)
    expect(after.filter((s) => s.startsWith('generate:'))).toHaveLength(1)
    await expect(rows.first()).toContainText('无额外授权的手写日报')
    await button('更多操作').click()
    await button('应用权限').click()
    await expect(manage(report, '撤回授权')).toBeVisible()
    await snapshot(page, 'granted')
    await arrange(app, [0, 1])
    await manage(report, '移除应用').click()
    await expect.poll(() => events(app)).toContainEqual(expect.stringMatching(/^confirm:.*:0$/))
    await expect(button(report)).toBeVisible()
    expect((await events(app)).some((s) => /^(access|revoke):/.test(s))).toBe(false)
    await manage(report, '移除应用').click()
    await expect(button(report)).toHaveCount(0)
    expect(await events(app)).toContain(`revoke:${reportId}`)
    await add(report)
    await open(report)
    await expect(rows.first()).toContainText('无额外授权的手写日报')
    expect((await events(app)).filter((s) => /^(access|revoke|delete):/.test(s))).toEqual([
      `revoke:${reportId}`,
      `access:${reportId}:none`,
    ])
  })
})

test('应用已提交但网关返回 policy-conflict：保留快照并重读，不自动重试或重新授权', async () => {
  await launch(async (page, app) => {
    const { button, add, open, intent, rows, draftSaved } = controls(page)
    await button('添加应用').click()
    await add(report)
    await open(report)
    await intent('edit').click()
    await button('新增一项').click()
    await rows.first().getByLabel('标题', { exact: true }).fill('待核对的手写输入')
    await draftSaved()
    await arrange(app, [], 'policy')
    await intent('save').click()
    await expect(page.getByText(/还不能确认是否成功/).first()).toBeVisible()
    await expect(rows.first().getByLabel('标题', { exact: true })).toHaveValue('待核对的手写输入')
    await expect
      .poll(async () => {
        const log = await events(app)
        const conflict = log.indexOf('conflict:policy')
        return conflict >= 0 && log.slice(conflict + 1).includes(`load:${reportId}`)
      })
      .toBe(true)
    expect((await events(app)).filter((s) => /^(save|access|confirm):/.test(s))).toEqual([
      `save:${reportId}`,
    ])
  })
})

test('交付出现扩展字段只读，不覆盖草稿；服务端停用后关闭页面', async () => {
  await launch(async (page, app) => {
    const { button, add, open, intent, rows, draftSaved, save } = controls(page)
    await button('添加应用').click()
    await add(report)
    await open(report)
    await intent('edit').click()
    await button('新增一项').click()
    const title = rows.first().getByLabel('标题', { exact: true })
    await title.fill('服务器上的合成原文')
    await save()
    await intent('edit').click()
    await title.fill('本机的合成编辑')
    await draftSaved()
    await arrange(app, [], 'extended')
    await button('刷新').click()
    await expect(page.getByText(/仅支持查看/)).toBeVisible()
    await expect(rows.first()).toContainText('服务器上的合成原文')
    await expect(page.locator('[data-intent]')).toHaveCount(0)
    await expect(page.getByText('合成扩展字段')).toHaveCount(0)
    expect(
      (await events(app)).filter((entry) => /^(save|access|generate|delete):/.test(entry)),
    ).toEqual([])
    await arrange(app)
    await button('刷新').click()
    await expect(title).toHaveValue('本机的合成编辑')
    await arrange(app, [], 'disabled')
    await button('刷新').click()
    await expect(button(report)).toHaveCount(0)
    await expect(rows).toHaveCount(0)
    await expect(page.getByText(/应用或权限有变/)).toBeVisible()
    expect(
      (await events(app)).filter((entry) => /^(save|access|generate|delete):/.test(entry)),
    ).toEqual([])
  })
})

test('随手清单：原始声明零授权添加、两项排序读回与冲突草稿保留', async () => {
  await launch(async (page, app) => {
    const { button, open, add, save, rows, draftSaved, keys, intent } = controls(page)
    await page.emulateMedia({ colorScheme: 'light' })
    await button('添加应用').click()
    await add(daylist)
    await open(daylist, '日期')
    await expect(page.getByText('这一天还没有内容')).toBeVisible()
    await expect(intent('generate')).toHaveCount(0)
    await expect(button('添加事项')).toBeEnabled()
    await snapshot(page, 'daylist-empty')
    const first = rows.first().getByLabel('事项', { exact: true })
    await button('添加事项').click()
    await expect(first).toBeFocused()
    for (const invalid of ['   ', '测'.repeat(513)]) {
      await first.fill(invalid)
      await expect(button('保存清单')).toHaveCount(0)
    }
    await first.fill('核对清单')
    await first.press('End')
    await first.press('Enter')
    await expect(first).toHaveValue('核对清单\n')
    await first.fill('核对清单和保存日期')
    await first.press('ControlOrMeta+Enter')
    const second = rows.last().getByLabel('事项', { exact: true })
    await expect(second).toBeFocused()
    await second.fill('检查重排顺序')
    await expect(rows.locator('textarea')).toHaveCount(1)
    await draftSaved()
    await snapshot(page, 'daylist-edit')
    const original = await keys()
    expect(new Set(original).size).toBe(2)
    await second.press('Alt+ArrowUp')
    expect(await keys()).toEqual([...original].reverse())
    await first.press('Alt+ArrowDown')
    expect(await keys()).toEqual(original)
    await rows.last().getByRole('button', { name: '移除', exact: true }).click()
    await expect(rows).toHaveCount(1)
    await button('撤销移除').click()
    expect(await keys()).toEqual(original)
    await button('上移').last().press('Enter')
    await draftSaved()
    await save()
    await button('资料库').click()
    await open(daylist, '日期')
    await expect(rows).toHaveCount(2)
    expect(await keys()).toEqual(original.reverse())
    await expect(rows.first()).toContainText('检查重排顺序')
    await expect(rows.last()).toContainText('核对清单和保存日期')
    expect((await events(app)).filter((s) => /^(access|confirm|save|generate):/.test(s))).toEqual([
      `access:${daylistId}:none`,
      `save:${daylistId}`,
    ])
    await snapshot(page, 'daylist')
    await expect(button('删除当天清单')).toHaveCount(0)
    await button('打开月历').click()
    const calendar = page.getByRole('dialog', { name: '月历' })
    await expect(calendar.getByRole('button', { name: `${day} 已有内容` })).toHaveAttribute(
      'aria-current',
      'date',
    )
    await snapshot(page, 'daylist-calendar')
    await button('下个月').click()
    await expect(calendar.getByText('2027年1月')).toBeVisible()
    await expect(calendar.locator('[aria-current]')).toHaveCount(0)
    await expect(calendar.locator('[data-date] i')).toHaveCount(0)
    await button('上个月').click()
    await calendar.getByRole('button', { name: `${day} 已有内容` }).click()
    await expect(calendar).toBeHidden()
    await button('后一天').click()
    await expect(page.getByText('这一天还没有内容')).toBeVisible()
    await button('编辑').click()
    await save()
    await expect(page.getByText('已保存空列表')).toBeVisible()
    await arrange(app, [0, 1])
    await button('更多操作').click()
    await button('删除当天清单').click()
    await expect(page.getByText('已取消操作')).toBeVisible()
    await expect(page.getByText('已保存空列表')).toBeVisible()
    expect((await events(app)).some((s) => s.startsWith('delete:'))).toBe(false)
    await button('更多操作').click()
    await button('删除当天清单').click()
    await expect(page.getByText('这一天还没有内容')).toBeVisible()
    await expect(button('删除当天清单')).toHaveCount(0)
    expect((await events(app)).filter((s) => s.startsWith('delete:'))).toEqual([
      `delete:${daylistId}`,
    ])
    await button('前一天').click()
    await expect(rows).toHaveCount(2)
    await expect(intent('edit')).toBeEnabled()
    await rows.first().getByText('检查重排顺序').click()
    await expect(first).toBeFocused()
    await expect(rows.last().getByLabel('事项', { exact: true })).toHaveCount(0)
    await first.fill('冲突后只保留在本机的合成草稿')
    await draftSaved()
    await arrange(app, [], 'revision')
    await button('保存清单').click()
    await expect(page.getByText(/其他设备有更新/).first()).toBeVisible()
    await expect(first).toHaveValue('冲突后只保留在本机的合成草稿')
    await button('资料库').click()
    await open(daylist, '日期')
    await expect(first).toHaveValue('冲突后只保留在本机的合成草稿')
    await expect(button('保存清单')).toBeDisabled()
    await page.getByText('对比最新内容', { exact: true }).click()
    await expect(page.getByText('另一端的合成修订', { exact: true })).toBeVisible()
    expect((await events(app)).filter((s) => /^(save|conflict|revoke|access):/.test(s))).toEqual([
      `save:${daylistId}`,
      'conflict:revision',
    ])
    await snapshot(page, 'daylist-conflict')
  })
})

test('随手清单离线：从我的授权按撤销修订 DELETE，不再请求页面或调用业务', async () => {
  await launch(async (page, app) => {
    const { button, manage, add } = controls(page)
    await button('添加应用').click()
    await add(daylist)
    await arrange(app, [1, 1], 'offline-conflict')
    await button('刷新').click()
    await expect(button(daylist)).toHaveCount(0)
    const revoke = manage(daylistId, '撤销授权')
    await expect(revoke).toBeEnabled()
    await snapshot(page, 'offline-grant')
    await revoke.click()
    await expect
      .poll(async () => {
        const log = await events(app)
        const conflict = log.indexOf('conflict:grant')
        return conflict >= 0 && log.slice(conflict + 1).includes('grants')
      })
      .toBe(true)
    await expect(revoke).toBeEnabled()
    expect((await events(app)).filter((s) => /^(attempt-revoke|revoke):/.test(s))).toEqual([
      `attempt-revoke:${daylistId}`,
    ])
    await revoke.click()
    await expect.poll(() => events(app)).toContain(`revoke:${daylistId}`)
    await expect(revoke).toHaveCount(0)
    const log = await events(app)
    expect(log.filter((s) => s === 'confirm:action:1')).toHaveLength(2)
    expect(log.filter((s) => /^(access|load|index|page|revoke):/.test(s))).toEqual([
      `revoke:${daylistId}`,
    ])
  })
})

test('候选只读统计：加载不请求授权；用户确认后手动刷新，仅显示查询结果', async () => {
  await launch(async (page, app) => {
    const { button, add, manage, rows } = controls(page)
    await button('添加应用').click()
    await add(stats)
    await arrange(app, [0, 1])
    await button(stats).click()
    const ask = page.locator('[data-request-permission]')
    await expect(ask).toBeEnabled()
    expect((await events(app)).filter((s) => /^(access|confirm):/.test(s))).toEqual([])
    await expect(page.locator('[data-intent],[data-local]')).toHaveCount(0)
    await ask.click()
    await expect.poll(() => events(app)).toContain('confirm:records:0')
    expect((await events(app)).some((s) => s.startsWith('access:'))).toBe(false)
    await expect(ask).toBeEnabled()
    await ask.click()
    await expect.poll(() => events(app)).toContain(`access:${statsId}:records.read`)
    await expect(page.getByText(/授权已更新/)).toBeVisible()
    await expect(rows).toHaveCount(0)
    const log = await events(app)
    expect(
      log
        .slice(log.lastIndexOf(`access:${statsId}:records.read`) + 1)
        .some((s) => /^(load|index):/.test(s)),
    ).toBe(false)
    await button('刷新').click()
    await expect(rows).toHaveCount(2)
    await expect(rows.first()).toContainText('记录总数：3')
    await expect(page.locator('[data-intent],[data-local]')).toHaveCount(0)
    await expect(button('添加事项')).toHaveCount(0)
    await snapshot(page, 'stats')
    await button('添加应用').click()
    await arrange(app, [1])
    await manage(stats, '详情与权限').click()
    await manage(stats, '撤回授权').click()
    await expect.poll(() => events(app)).toContain(`access:${statsId}:none`)
    await expect(button(stats)).toBeEnabled()
    await expect(manage(stats, '撤回授权')).toHaveCount(0)
    await button(stats).click()
    await expect(ask).toBeEnabled()
    await expect(rows).toHaveCount(0)
    expect((await events(app)).filter((s) => /^(save|delete|revoke|generate):/.test(s))).toEqual([])
  })
})
