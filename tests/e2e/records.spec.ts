import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test'

async function launch(
  mode: 'records' | 'offline',
  run: (page: Page, app: ElectronApplication) => Promise<void>,
) {
  const app = await electron.launch({
    args: [
      '--user-data-dir=' + test.info().outputPath('records-profile'),
      'tests/fixtures/desktop.mjs',
    ],
    env: { ...process.env, EAR_FAKE_STATE: mode, EAR_RECORD_FAULT: '' },
  })
  try {
    await run(await app.firstWindow(), app)
  } finally {
    await app.close()
  }
}

function controls(page: Page) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const rows = page.getByRole('article')
  const transcript = rows.filter({ hasText: '合成语音片段' })
  async function login(remember = false) {
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('密码').fill('synthetic-only')
    if (remember) await page.getByLabel('记住登录').check()
    await button('登录').click()
    await button('服务器记录').click()
    await expect(rows).toHaveCount(3)
    await expect(transcript).toHaveCount(1)
  }
  return { button, rows, transcript, login }
}

async function snapshot(page: Page, name: 'records' | 'records-narrow' | 'records-source') {
  const overflow = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll('html,.sidebar,.page,.content,section,article,.row,form,dl'),
    )
      .filter((node) => node.scrollWidth > node.clientWidth + 1)
      .map((node) => node.className || node.tagName),
  )
  expect(overflow).toEqual([])
  if (process.env.EAR_UI_PREVIEW === '1')
    await page.screenshot({
      path: `.cache/ui-check/${name}.png`,
      scale: 'css',
      animations: 'disabled',
    })
}

test('服务器记录：跨页去重、只读详情、原始数据双向关联与当地自然日查询', async () => {
  await launch('records', async (page, app) => {
    const { button, rows, transcript, login } = controls(page)
    await page.emulateMedia({ colorScheme: 'light' })
    await button('本机资料').click()
    await expect(button('服务器记录')).toHaveCount(0)
    await button('返回登录').click()
    await login()
    await expect(rows.filter({ hasText: '合成基础记录' })).toHaveCount(1)
    await expect(rows.filter({ hasText: '另一个来源' })).toHaveCount(1)
    await snapshot(page, 'records')
    await page.getByLabel('搜索记录').fill('基础记录')
    await expect(rows).toHaveCount(2)
    await page.getByLabel('搜索记录').fill('')
    await rows
      .filter({ hasText: '另一个来源' })
      .getByRole('button', { name: '查看原始数据' })
      .click()
    await expect(page.getByRole('alert')).toContainText('原始数据不存在或当前账号无权查看')
    await expect(rows).toHaveCount(3)

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(800, 640))
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(800)
    await page.emulateMedia({ colorScheme: 'dark' })
    await transcript.getByRole('button', { name: '详情', exact: true }).click()
    const content = page.locator('.content')
    await expect(content).toContainText('<em id="literal-tag">请保留原文</em>')
    await expect(content).toContainText('正文结束。')
    await expect(content).toContainText(/T\d{2}:\d{2}:\d{2}\.623000Z/)
    await expect(page.locator('#literal-tag')).toHaveCount(0)
    await snapshot(page, 'records-narrow')
    await transcript.getByRole('button', { name: '查看原始数据', exact: true }).click()
    await expect(button('收起原始数据')).toBeVisible()
    await expect(content).toContainText('合成音频来源核对')
    await snapshot(page, 'records-source')
    await expect(button('服务器记录')).toHaveAttribute('aria-current', 'page')

    await button('服务器上的原始数据').click()
    await button('关联记录').click()
    await expect(button('服务器记录')).toHaveAttribute('aria-current', 'page')
    await expect(rows).toHaveCount(2)
    await expect(transcript).toHaveCount(1)
    await expect(rows.filter({ hasText: '合成基础记录' })).toHaveCount(1)
    await expect(content).not.toContainText('另一个来源')
    await button('全部来源').click()
    await expect(rows).toHaveCount(3)
    await page.getByLabel('开始日期').fill('2025-04-02')
    await page.getByLabel('结束日期').fill('2025-04-02')
    await button('查询').click()
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText('合成归档记录')
    await expect(content).not.toContainText('合成语音片段')
  })
})

test('服务器记录：取消翻页后可以再次查询，错误日期不会触发读请求', async () => {
  await launch('records', async (page, app) => {
    const { button, rows, login } = controls(page)
    await login()
    await app.evaluate(() => {
      process.env.EAR_RECORD_FAULT = 'hold'
    })
    await button('刷新').click()
    await button('取消查询').click()
    await expect(page.getByRole('alert')).toContainText('已取消查询')
    await expect(rows).toHaveCount(3)
    await page.getByLabel('开始日期').fill('2025-04-03')
    await page.getByLabel('结束日期').fill('2025-04-02')
    await button('查询').click()
    await expect(page.getByRole('alert')).toContainText('开始日期不能晚于结束日期')
    await page.getByLabel('开始日期').fill('2025-04-02')
    await button('查询').click()
    await expect(rows).toHaveCount(1)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
})

test('服务器记录：分页失败保留完整结果；401 后清除账号记录与详情', async () => {
  await launch('records', async (page, app) => {
    const { button, rows, transcript, login } = controls(page)
    await login()
    await app.evaluate(() => {
      process.env.EAR_RECORD_FAULT = 'second-page'
    })
    await button('刷新').click()
    await expect(page.getByRole('alert')).toBeVisible()
    const content = page.locator('.content')
    await expect(content).toContainText('上次完整结果')
    await expect(content).not.toContainText('未收齐的第一页')
    await expect(content).not.toContainText('暂无记录')
    await expect(rows).toHaveCount(3)
    await app.evaluate(() => {
      process.env.EAR_RECORD_FAULT = ''
    })
    await button('刷新').click()
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(content).not.toContainText('上次完整结果')
    await transcript.getByRole('button', { name: '详情', exact: true }).click()
    await expect(content).toContainText('正文结束。')
    await app.evaluate(() => {
      process.env.EAR_RECORD_FAULT = 'expired'
    })
    await button('刷新').click()
    await expect(page.getByLabel('用户名')).toBeVisible()
    await expect(rows).toHaveCount(0)
    await expect(page.locator('body')).not.toContainText('合成语音片段')
    await expect(page.locator('body')).not.toContainText('正文结束。')
  })
})

test('服务器记录：重启后离线登录不能重新读取或展示上次记录', async () => {
  await launch('records', async (page) => controls(page).login(true))
  await launch('offline', async (page) => {
    const { button, rows } = controls(page)
    await expect(page.getByText('离线', { exact: true })).toBeVisible()
    await button('服务器记录').click()
    await expect(button('查询')).toBeDisabled()
    await expect(rows).toHaveCount(0)
    await expect(page.locator('body')).not.toContainText('合成语音片段')
  })
})
