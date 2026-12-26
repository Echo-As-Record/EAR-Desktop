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
    await expect(button('账号文件')).toBeVisible()
  }
  return { panel, button, group, login }
}

test('统一设置：访客、草稿保护、共用偏好与换服前确认', async () => {
  await launch('online', async (page) => {
    const { panel, button, group, login } = controls(page)
    await button('不登录，直接使用').click()
    await button('设置').click()
    await expect(panel.getByRole('navigation').getByRole('button')).toHaveText([
      '账号',
      '录音与导入',
      '文件保留时间',
      '自动上传',
      '空间与权限',
    ])
    await group('自动上传').click()
    await expect(panel.getByRole('checkbox')).toHaveCount(0)
    await group('空间与权限').click()
    await expect(panel).not.toContainText('账号文件')
    await group('录音与导入').click()
    await panel.getByLabel('录音分段时长').selectOption('15')
    await group('账号').click()
    await group('继续编辑').click()
    await expect(panel.getByLabel('录音分段时长')).toHaveValue('15')
    await page.keyboard.press('Escape')
    await group('放弃更改').click()
    await button('录音与导入').click()
    await button('录音与导入设置').click()
    await expect(panel.getByLabel('录音分段时长')).toHaveValue('30')
    await panel.getByLabel('录音分段时长').selectOption('5')
    await group('保存设置').click()
    await expect(panel).toHaveCount(0)
    await button('设置').click()
    await group('前往登录').click()
    await login()
    await button('设置').click()
    await group('录音与导入').click()
    await expect(panel.getByLabel('录音分段时长')).toHaveValue('5')
    await group('自动上传').click()
    await panel.getByLabel('自动上传新导入的音频').check()
    await group('保存设置').click()
    // The native confirmation defaults to cancel in this profile.
    await expect(panel.getByRole('status')).toHaveText('设置未更改')
    await expect(panel.getByLabel('自动上传新导入的音频')).not.toBeChecked()
    await group('账号').click()
    await group('更换服务器').click()
    await group('取消').click()
    await expect(group('退出登录')).toBeVisible()
    await group('更换服务器').click()
    await group('退出并更换服务器').click()
    await expect(page.getByLabel('服务器地址')).toBeVisible()
    await expect(button('账号文件')).toHaveCount(0)
  })
})

test('接收方与传输中心共用策略，暂停期间入队，关闭期间不补传', async () => {
  await launch('transfer', async (page) => {
    const { panel, button, group, login } = controls(page)
    const importFile = async () => {
      await button('资料库').click()
      await button('账号文件').click()
      await button('导入音频').click()
      await page.getByLabel('录音开始时间').fill('2026-12-17T14:00')
      await button('确认导入').click()
      await expect(page.getByRole('status')).toContainText('已导入账号文件')
    }
    await login()
    await button('设置').click()
    await group('自动上传').click()
    await group('暂停所有账号上传').click()
    await expect(group('恢复所有账号上传')).toBeEnabled()
    await panel.getByLabel('自动上传新导入的音频').check()
    await group('保存设置').click()
    await expect(panel.getByRole('status')).toHaveText('设置已保存')
    if (process.env.EAR_UI_PREVIEW === '1')
      await page.screenshot({
        path: '.cache/ui-check/settings.png',
        scale: 'css',
        animations: 'disabled',
      })
    await group('关闭设置').click()
    await importFile()
    await button('上传管理').click()
    await expect(button('恢复所有账号上传')).toBeVisible()
    await expect(page.locator('.transfer-job')).toHaveCount(1)
    await button('自动上传设置').click()
    await expect(panel.getByLabel('自动上传新导入的音频')).toBeChecked()
    await panel.getByLabel('自动上传新导入的音频').uncheck()
    await group('保存设置').click()
    await expect(page.locator('.transfer-job')).toContainText('已暂停')
    await importFile()
    await button('上传管理').click()
    await button('自动上传设置').click()
    await panel.getByLabel('自动上传新导入的音频').check()
    await group('保存设置').click()
    await expect(panel).toHaveCount(0)
    await button('恢复所有账号上传').click()
    await expect(button('暂停所有账号上传')).toBeEnabled()
    const result = await page.evaluate(() => window.ear.transfers())
    if (!result.ok) throw new Error(result.error)
    expect(result.value.jobs).toHaveLength(1)
    expect(result.value.jobs[0]?.state).toBe('paused')
    expect(result.value.policy.auto).toEqual({ 'file-import': true, microphone: false })
  })
})
