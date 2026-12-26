import { test, expect, _electron as electron } from '@playwright/test'
import type { DesktopBridge } from '../../src/contracts/desktop'

declare global {
  interface Window {
    ear: DesktopBridge
  }
}

test('启动本地 React 窗口，不暴露 Node 或特权接口', async () => {
  const desktop = await electron.launch({
    args: ['--user-data-dir=' + test.info().outputPath('profile'), 'tests/fixtures/desktop.mjs'],
    timeout: 25000,
  })
  try {
    const page = await desktop.firstWindow()
    await expect(page).toHaveTitle('EAR Desktop')
    expect(new URL(page.url()).protocol).toBe('file:')
    await expect(page.getByRole('main', { name: 'EAR Desktop' })).toBeAttached()
    expect(
      await page.evaluate(() => ['require', 'process', 'electron'].filter((k) => k in window)),
    ).toEqual([])
    await expect
      .poll(() =>
        desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible()),
      )
      .toBe(true)
    expect(await page.evaluate(() => window.open('about:blank') === null)).toBe(true)
    expect(desktop.windows()).toHaveLength(1)
    expect(await page.evaluate(() => Object.keys(window.ear).sort())).toEqual([
      'appCall',
      'appChange',
      'appClose',
      'appDraft',
      'appGrants',
      'appOpen',
      'appRemove',
      'appsList',
      'audit',
      'cancelDownload',
      'claim',
      'configure',
      'configureCollectors',
      'connect',
      'control',
      'discover',
      'download',
      'login',
      'logout',
      'micBegin',
      'micStop',
      'micWrite',
      'onMicShutdown',
      'refresh',
      'register',
      'remoteDetail',
      'remoteList',
      'remove',
      'rename',
      'save',
      'select',
      'setPolicy',
      'state',
      'transfers',
      'upload',
    ])
    expect(await page.evaluate(async () => (await window.ear.select()).ok)).toBe(false)
    expect(await page.evaluate(() => window.ear.appsList())).toMatchObject({
      ok: false,
      code: 'session',
    })
    expect(await page.evaluate(() => window.ear.audit())).toMatchObject({
      ok: false,
      code: 'session',
    })
    await page.getByRole('button', { name: '注册账号' }).click()
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('展示名（选填）').fill('Test')
    await page.getByLabel('密码', { exact: true }).fill('synthetic-only')
    await page.getByLabel('确认密码').fill('different')
    await page.getByRole('button', { name: '创建账号' }).click()
    await expect(page.getByRole('alert')).toContainText('不一致')
    await page.getByLabel('确认密码').fill('synthetic-only')
    await page.getByRole('button', { name: '创建账号' }).click()
    await expect(page.getByRole('status')).toContainText('注册成功')
    await expect(page.getByLabel('密码')).toHaveValue('')
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('密码').fill('not-correct')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('用户名或密码错误')
    await page.getByLabel('密码').fill('synthetic-only')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('button', { name: '导入 M4A' }).click()
    await page.getByLabel('录音开始时间').fill('2026-12-17T14:00')
    await page.getByLabel('来源', { exact: true }).selectOption('voice_recorder')
    await page.getByRole('button', { name: '保存到本地' }).click()
    await expect(page.getByRole('status')).toHaveText('已保存到本地')
    await page.getByRole('button', { name: '检查副本' }).click()
    await expect(page.getByRole('status')).toContainText('1 份可用，0 份缺失或损坏')
    await page.getByRole('button', { name: '上传', exact: true }).click()
    await expect(page.getByRole('status')).toHaveText('上传成功')
    const receipt = await page.locator('article code').textContent()
    expect(receipt).toContain('SHA-256')
    await page.getByText(/查看回执/).click()
    await page.getByRole('button', { name: '重传验证' }).click()
    await expect(page.getByRole('status')).toHaveText('上传成功')
    expect(await page.locator('article code').textContent()).toEqual(receipt)
    await page.getByRole('button', { name: '账号菜单' }).click()
    await page.getByRole('button', { name: '退出登录' }).click()
    await expect(page.getByLabel('用户名')).toBeVisible()
    expect(await page.evaluate(() => window.ear.state())).toMatchObject({
      ok: true,
      value: { user: null, items: [] },
    })
  } finally {
    await desktop.close()
  }
})
