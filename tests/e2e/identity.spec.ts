import { test, expect, _electron as electron, type Page } from '@playwright/test'
import { TEST_ORIGIN } from '../../src/contracts/desktop'

async function launch(mode: string, run: (page: Page) => Promise<void>) {
  const desktop = await electron.launch({
    args: [
      '--user-data-dir=' + test.info().outputPath('identity-profile'),
      'tests/fixtures/desktop.mjs',
    ],
    env: { ...process.env, EAR_FAKE_STATE: mode },
    timeout: 15000,
  })
  try {
    const page = await desktop.firstWindow()
    await run(page)
  } finally {
    await desktop.close()
  }
}

async function login(page: Page) {
  await page.getByLabel('用户名').fill('test_user')
  await page.getByLabel('密码').fill('synthetic-only')
  await page.getByLabel('记住登录').check()
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await checkRemembered(page)
}

async function checkRemembered(page: Page, expected?: string) {
  const menu = page.getByRole('dialog', { name: '当前账号' })
  await page.getByRole('button', { name: '账号菜单' }).click()
  await expect(menu.getByText('已记住登录', { exact: true })).toBeVisible()
  if (expected) await expect(menu.getByText(expected, { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
}

test('更换服务必须先核验并确认，已登录不能直接更换，重启仅恢复原目标', async () => {
  const alt = 'https://desktop-test.invalid'
  await launch('online', async (page) => {
    await expect(page.getByText(TEST_ORIGIN, { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeEnabled()
    expect(
      await page.evaluate(() => window.ear.configure('https://desktop-test.invalid', 'fake')),
    ).toMatchObject({ ok: false })
    await page.getByRole('button', { name: '更换服务器' }).click()
    await page.getByLabel('服务器地址').fill(alt)
    await page.getByRole('button', { name: '检查服务器' }).click()
    await expect(page.getByText('01941f29-7c00-7a31-8d92-34a6d38c1e71')).toBeVisible()
    await page.getByRole('button', { name: '确认切换' }).click()
    await expect(page.getByText('服务器已切换，请登录。')).toBeVisible()
    await login(page)
    await expect(page.getByRole('button', { name: '账号菜单' })).toContainText('用途未核实')
    expect(await page.evaluate(() => window.ear.transfers())).toMatchObject({
      ok: true,
      value: { cleanupAllowed: false },
    })
    expect(
      await page.evaluate(() =>
        window.ear.setPolicy({
          paused: false,
          auto: { microphone: false, 'file-import': false },
          retention: 7,
        }),
      ),
    ).toMatchObject({ ok: false })
    expect(await page.evaluate(() => window.ear.discover('https://example.org'))).toMatchObject({
      ok: false,
    })
    expect(JSON.stringify(await page.evaluate(() => window.ear.state()))).not.toContain(
      'synthetic-session',
    )
  })
  await launch('online', async (page) => {
    await checkRemembered(page, alt)
    await expect(page.getByRole('button', { name: '添加应用' })).toBeVisible()
  })
  await launch('revoked', async (page) => {
    await expect(page.getByLabel('用户名')).toBeVisible()
    expect(await page.evaluate(() => window.ear.state())).toMatchObject({
      ok: true,
      value: { items: [], user: null, remembered: false },
    })
  })
  await launch('offline', async (page) => {
    await expect(page.getByLabel('用户名')).toBeVisible()
  })
})

test('自定义目标只提供 dev0-1：重启复核后保留基础资料能力，不显示应用入口', async () => {
  await launch('legacy-alt', async (page) => {
    await page.getByRole('button', { name: '更换服务器' }).click()
    await page.getByLabel('服务器地址').fill('https://desktop-test.invalid')
    await page.getByRole('button', { name: '检查服务器' }).click()
    await page.getByRole('button', { name: '确认切换' }).click()
    await expect(page.getByText('服务器已切换，请登录。')).toBeVisible()
    await login(page)
    await expect(page.getByRole('button', { name: '添加应用' })).toHaveCount(0)
  })
  await launch('legacy-alt', async (page) => {
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await checkRemembered(page)
    await expect(button('添加应用')).toHaveCount(0)
    await expect(page.getByText('我的应用', { exact: true })).toHaveCount(0)
    await button('导入 M4A').click()
    await page.getByLabel('录音开始时间').fill('2026-12-17T14:00')
    await page.getByLabel('来源', { exact: true }).selectOption('voice_recorder')
    await button('保存到本地').click()
    await button('上传').click()
    await expect(page.getByRole('status')).toHaveText('上传成功')
    await button('服务器').click()
    await expect(page.getByRole('article')).toContainText('ear-synthetic.m4a')
  })
})

test('服务维护锁定资料，重启后不能借离线解锁；显式在线复核可恢复原登录', async () => {
  await launch('online', login)
  await launch('maintenance', async (page) => {
    await expect(page.getByRole('button', { name: '重新验证已保存的登录' })).toBeEnabled()
    expect(await page.evaluate(() => window.ear.state())).toMatchObject({
      ok: true,
      value: { user: null, items: [], pendingRecheck: true },
    })
  })
  await launch('offline', async (page) => {
    await expect(page.getByRole('button', { name: '重新验证已保存的登录' })).toBeEnabled()
    await expect(page.getByRole('button', { name: '账号资料' })).toHaveCount(0)
  })
  await launch('maintenance', async (page) => {
    await page.getByRole('button', { name: '重新验证已保存的登录' }).click()
    await checkRemembered(page)
    await expect(page.getByRole('button', { name: '账号资料' })).toBeVisible()
  })
})

test('离线仅开放已有会话的本地副本；确认本地退出后不再恢复', async () => {
  await launch('online', async (page) => {
    await login(page)
    await page.getByRole('button', { name: '导入 M4A' }).click()
    await page.getByLabel('录音开始时间').fill('2026-12-17T14:00')
    await page.getByRole('button', { name: '保存到本地' }).click()
    await expect(page.getByRole('status')).toHaveText('已保存到本地')
  })
  await launch('offline', async (page) => {
    await expect(page.getByRole('button', { name: '账号菜单' })).toContainText('离线')
    await expect(page.getByRole('article')).toContainText('ear-synthetic.m4a')
    await expect(page.getByRole('button', { name: '上传', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const panel = page.getByRole('dialog')
    await expect(panel).toContainText('当前服务器 · 离线')
    await panel.getByRole('button', { name: '本地保存' }).click()
    await expect(panel.getByLabel('本地保留期限')).toBeDisabled()
    await panel.getByRole('button', { name: '接收方' }).click()
    await expect(panel.getByLabel('麦克风自动上传')).not.toBeChecked()
    await panel.getByRole('button', { name: '关闭设置' }).click()
    await page.getByRole('button', { name: '账号菜单' }).click()
    await page.getByRole('button', { name: '退出登录' }).click()
    await page.getByRole('button', { name: '仅退出本机' }).click()
    await expect(page.getByLabel('用户名')).toBeVisible()
  })
  await launch('online', async (page) => {
    await expect(page.getByLabel('用户名')).toBeVisible()
    await expect(page.getByText('ear-synthetic.m4a')).toHaveCount(0)
  })
})
