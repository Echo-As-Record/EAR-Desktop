import { test, expect, _electron as electron, type Page } from '@playwright/test'

async function launch(mode: string, run: (page: Page) => Promise<void>) {
  const app = await electron.launch({
    args: [
      '--user-data-dir=' + test.info().outputPath('settings-profile'),
      'tests/fixtures/desktop.mjs',
    ],
    env: { ...process.env, EAR_FAKE_STATE: mode },
  })
  try {
    await run(await app.firstWindow())
  } finally {
    await app.close()
  }
}

function controls(page: Page) {
  const panel = page.getByRole('dialog', { name: '设置' })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const group = (name: string) => panel.getByRole('button', { name, exact: true })
  async function login() {
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('密码').fill('synthetic-only')
    await button('登录').click()
    await expect(button('账号资料')).toBeVisible()
  }
  return { panel, button, group, login }
}

test('统一设置：访客、草稿保护、共用偏好与换服前确认', async () => {
  await launch('online', async (page) => {
    const { panel, button, group, login } = controls(page)
    await button('本机资料').click()
    await button('设置').click()
    await expect(panel.getByRole('navigation').getByRole('button')).toHaveText([
      '账号',
      '本机读取',
      '本地保存',
      '接收方',
      '这台电脑',
    ])
    await group('接收方').click()
    await expect(panel.getByRole('checkbox')).toHaveCount(0)
    await group('这台电脑').click()
    await expect(panel).not.toContainText('当前账号')
    await group('本机读取').click()
    await panel.getByLabel('自动封段').selectOption('15')
    await group('账号').click()
    await group('继续编辑').click()
    await expect(panel.getByLabel('自动封段')).toHaveValue('15')
    await page.keyboard.press('Escape')
    await group('放弃更改').click()
    await button('采集').click()
    await button('采集设置').click()
    await expect(panel.getByLabel('自动封段')).toHaveValue('30')
    await panel.getByLabel('自动封段').selectOption('5')
    await group('保存设置').click()
    await expect(panel).toHaveCount(0)
    await button('设置').click()
    await group('前往登录').click()
    await login()
    await button('设置').click()
    await group('本机读取').click()
    await expect(panel.getByLabel('自动封段')).toHaveValue('5')
    await group('接收方').click()
    await panel.getByLabel('文件导入自动上传').check()
    await group('保存传输设置').click()
    // The native confirmation defaults to cancel in this profile.
    await expect(panel.getByRole('status')).toHaveText('传输设置未变更')
    await expect(panel.getByLabel('文件导入自动上传')).not.toBeChecked()
    await group('账号').click()
    await group('更换服务器').click()
    await group('取消').click()
    await expect(group('退出登录')).toBeVisible()
    await group('更换服务器').click()
    await group('退出并更换服务器').click()
    await expect(page.getByLabel('服务器地址')).toBeVisible()
    await expect(button('账号资料')).toHaveCount(0)
  })
})

test('接收方与传输中心共用策略，暂停期间入队，关闭期间不补传', async () => {
  await launch('transfer', async (page) => {
    const { panel, button, group, login } = controls(page)
    const importFile = async () => {
      await button('资料').click()
      await button('账号资料').click()
      await button('导入 M4A').click()
      await page.getByLabel('录音开始时间').fill('2026-12-17T14:00')
      await button('保存到本地').click()
      await expect(page.getByRole('status')).toContainText('已保存到本地')
    }
    await login()
    await button('设置').click()
    await group('接收方').click()
    await group('全部暂停').click()
    await expect(group('全部恢复')).toBeEnabled()
    await panel.getByLabel('文件导入自动上传').check()
    await group('保存传输设置').click()
    await expect(panel.getByRole('status')).toHaveText('传输设置已保存')
    if (process.env.EAR_UI_PREVIEW === '1')
      await page.screenshot({
        path: '.cache/ui-check/settings.png',
        scale: 'css',
        animations: 'disabled',
      })
    await group('关闭设置').click()
    await importFile()
    await button('同步').click()
    await expect(button('全部恢复')).toBeVisible()
    await expect(page.locator('.transfer-job')).toHaveCount(1)
    await button('传输设置').click()
    await expect(panel.getByLabel('文件导入自动上传')).toBeChecked()
    await panel.getByLabel('文件导入自动上传').uncheck()
    await group('保存传输设置').click()
    await expect(page.locator('.transfer-job')).toContainText('已暂停')
    await importFile()
    await button('同步').click()
    await button('传输设置').click()
    await panel.getByLabel('文件导入自动上传').check()
    await group('保存传输设置').click()
    await expect(panel).toHaveCount(0)
    await button('全部恢复').click()
    await expect(button('全部暂停')).toBeEnabled()
    const result = await page.evaluate(() => window.ear.transfers())
    if (!result.ok) throw new Error(result.error)
    expect(result.value.jobs).toHaveLength(1)
    expect(result.value.jobs[0]?.state).toBe('paused')
    expect(result.value.policy.auto).toEqual({ 'file-import': true, microphone: false })
  })
})
