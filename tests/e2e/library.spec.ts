import { test, expect, _electron as electron } from '@playwright/test'

test('本机导入、详情及改名；取消后再转入，失败重试和本地移除', async () => {
  const app = await electron.launch({
    args: [
      '--user-data-dir=' + test.info().outputPath('library-profile'),
      'tests/fixtures/desktop.mjs',
    ],
    env: { ...process.env, EAR_FAKE_STATE: 'library' },
  })
  try {
    const page = await app.firstWindow()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('不登录，直接使用').click()
    await button('导入音频').click()
    await page.getByLabel('录音开始时间').fill('2026-12-17T14:00')
    await page.getByLabel('来源', { exact: true }).selectOption('voice_recorder')
    await button('确认导入').click()
    await button('改名').click()
    await page.getByLabel('本机显示名称').fill('合成样本 A')
    await button('保存名称').click()
    await expect(page.getByRole('article')).toContainText('合成样本 A')
    await expect(page.getByRole('listbox').getByRole('option', { selected: true })).toContainText(
      '合成样本 A',
    )
    await page.getByLabel('搜索资料').fill('无结果')
    await expect(page.locator('article')).toHaveCount(0)
    await expect(page.getByText('没有匹配的资料')).toBeVisible()
    await button('清除筛选').click()
    await expect(page.getByLabel('搜索资料')).toHaveValue('')
    await page.getByLabel('搜索资料').fill('样本')
    await page.getByLabel('筛选来源').selectOption('unknown')
    await expect(page.locator('article')).toHaveCount(0)
    await page.getByLabel('筛选来源').selectOption('voice_recorder')
    await button('详情').click()
    await expect(page.locator('article dt')).toHaveCount(14)
    await expect(page.locator('article dd').first()).toHaveText('ear-synthetic.m4a')
    await expect(button('上传')).toHaveCount(0)
    await button('返回登录').click()
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('密码').fill('synthetic-only')
    await button('登录').click()
    await expect(button('账号文件')).toBeVisible()
    await expect(page.locator('article')).toHaveCount(0)
    await button('仅本机').click()
    await expect(page.getByRole('article')).toContainText('test_user')
    await expect(page.getByRole('article')).toContainText('https://vps-hw.hangjuan.cn:20002')
    await button('移入账号并上传').click()
    await expect(button('移入账号并上传')).toBeEnabled()
    await button('移入账号并上传').click()
    await expect(button('重试上传')).toBeVisible()
    await expect(page.getByRole('alert')).toContainText('已转入账号')
    await button('重试上传').click()
    await page.getByText(/上传详情/).click()
    await expect(button('重新上传')).toBeVisible()
    await button('仅本机').click()
    await expect(page.locator('article')).toHaveCount(0)
    await button('账号文件').click()
    await button('详情').click()
    await button('删除本地副本').click()
    await expect(button('删除本地副本')).toBeEnabled()
    await button('删除本地副本').click()
    await expect(page.getByRole('status')).toContainText('已删除本地副本')
    await expect(page.locator('article')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('采集日期排序与选中资料相互独立，窄屏筛选和方向键不丢焦点', async () => {
  const app = await electron.launch({
    args: [
      '--user-data-dir=' + test.info().outputPath('browser-profile'),
      'tests/fixtures/desktop.mjs',
    ],
    env: { ...process.env, EAR_FAKE_STATE: 'online' },
  })
  try {
    const page = await app.firstWindow()
    await page.emulateMedia({ colorScheme: 'light' })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const list = page.getByRole('listbox')
    const selected = list.getByRole('option', { selected: true })
    const summary = page.getByRole('article', { name: '选中资料' })
    const screenshot = async (name: string) => {
      if (process.env.EAR_UI_PREVIEW === '1')
        await page.screenshot({
          path: `.cache/ui-check/${name}.png`,
          scale: 'css',
          animations: 'disabled',
        })
    }
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('密码').fill('synthetic-only')
    await button('登录').click()
    await expect(page.getByText('还没有录音')).toBeVisible()
    const entries = [
      ['26T15:10', '周末排练 · 第一遍合奏'],
      ['26T10:20', '十二月项目回顾'],
      ['25T17:30', '演出前的准备工作'],
      ['25T14:50', '读书会 · 冬日随记'],
      ['25T09:00', '早间灵感'],
    ] as const
    for (const [time, name] of entries) {
      await button('导入音频').click()
      await page.getByLabel('录音开始时间').fill(`2026-12-${time}`)
      await page.getByLabel('来源', { exact: true }).selectOption('voice_recorder')
      await page.getByLabel('录音备注').fill('合成音频样本，仅用于检查资料列表和摘要。')
      await button('确认导入').click()
      await expect(summary).toContainText('ear-synthetic.m4a')
      await button('改名').click()
      await page.getByLabel('本机显示名称').fill(name)
      await button('保存名称').click()
      await expect(selected).toContainText(name)
    }
    await expect(list.getByRole('option')).toHaveCount(entries.length)
    await expect(list.getByRole('option').first()).toContainText(entries[0][1])
    await expect(summary).toContainText(entries[4][1])
    await selected.press('Home')
    await expect(selected).toContainText(entries[0][1])
    await selected.press('ArrowDown')
    await expect(selected).toBeFocused()
    await expect(summary).toContainText(entries[1][1])
    await button('上传').click()
    await expect(page.getByText(/上传详情/)).toBeVisible()
    await expect(selected).toContainText('已上传')
    await button('关闭提示').click()
    await expect(page.getByRole('status')).toHaveCount(0)
    await expect(summary).toContainText(entries[1][1])
    await screenshot('library-filled')
    await page.getByLabel('筛选状态').selectOption('pending')
    await expect(list.getByRole('option')).toHaveCount(entries.length - 1)
    await page.getByLabel('筛选状态').selectOption('all')
    await expect(summary).toContainText(entries[1][1])
    await page.getByLabel('搜索资料').fill('合成音频')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(800, 640))
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(800)
    await selected.press('End')
    await expect(selected).toBeFocused()
    await expect(selected).toBeInViewport()
    await expect(summary).toContainText(entries[4][1])
    await expect(page.getByLabel('搜索资料')).toHaveValue('合成音频')
    await expect(page.locator('.lb-browser')).toHaveJSProperty(
      'scrollWidth',
      await page.locator('.lb-browser').evaluate((el) => el.clientWidth),
    )
    await screenshot('library-compact')
    await button('详情').click()
    await expect(summary.locator('dt')).toHaveCount(14)
    await selected.press('ArrowUp')
    await expect(selected).toContainText(entries[3][1])
    await expect(summary.locator('dt')).toHaveCount(0)
  } finally {
    await app.close()
  }
})
