import { test, expect, _electron as electron } from '@playwright/test'

test('桌面布局：最小窗口可访问导航、采集、资料、传输与服务端动作', async () => {
  const app = await electron.launch({
    args: [
      '--user-data-dir=' + test.info().outputPath('layout-profile'),
      'tests/fixtures/desktop.mjs',
    ],
    env: { ...process.env, EAR_FAKE_STATE: 'online' },
  })
  try {
    const page = await app.firstWindow()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const snapshot = async (name: string) => {
      if (process.env.EAR_UI_PREVIEW === '1')
        await page.screenshot({
          path: `.cache/ui-check/${name}.png`,
          scale: 'css',
          animations: 'disabled',
        })
      const overflow = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll(
            'html,.sidebar,.page,.content,section,.filters,.actions,.row,dialog,.settings-body,.setting-row',
          ),
        )
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.className || el.tagName),
      )
      expect(overflow).toEqual([])
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await expect(button('登录')).toBeEnabled()
    await snapshot('login')
    await button('本机资料').click()
    await expect(button('返回登录')).toBeVisible()
    await expect(button('账号资料')).toHaveCount(0)
    await expect(button('添加应用')).toHaveCount(0)
    await snapshot('guest')
    await button('返回登录').click()
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('密码').fill('synthetic-only')
    await button('登录').click()
    await expect(button('账号资料')).toHaveAttribute('aria-current', 'page')
    await expect(button('添加应用')).toBeEnabled()
    await expect(button('服务器记录')).toHaveCount(0)
    await snapshot('desk-empty')
    await button('导入 M4A').click()
    await expect(page.getByLabel('保存到', { exact: true })).toBeDisabled()
    await snapshot('import')
    await page.getByLabel('录音开始时间').fill('2026-12-17T14:00')
    await page.getByLabel('来源', { exact: true }).selectOption('voice_recorder')
    await button('保存到本地').click()
    await button('上传').click()
    await expect(page.getByText(/查看回执/)).toBeVisible()
    await snapshot('library')
    await button('录音').click()
    await expect(button('开始录音')).toBeEnabled()
    await snapshot('capture')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(800, 640))
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(800)
    await snapshot('capture-narrow')
    await button('资料').click()
    await button('详情').click()
    await snapshot('narrow')
    await button('采集').click()
    await button('采集设置').click()
    await expect(button('保存设置')).toBeDisabled()
    await page.getByLabel('自动封段').selectOption('5')
    await expect(button('保存设置')).toBeEnabled()
    await snapshot('preferences')
    await button('取消').click()
    await button('同步').click()
    await expect(button('全部暂停')).toBeEnabled()
    await snapshot('queue')
    await page.emulateMedia({ colorScheme: 'dark' })
    await button('传输设置').click()
    await expect(page.getByLabel('麦克风自动上传')).toBeVisible()
    await snapshot('settings-receiver')
    await button('关闭设置').click()
    await button('资料').click()
    await button('服务器').click()
    await expect(button('下载原件')).toBeVisible()
    await snapshot('remote')
    await button('退出登录').click()
    await expect(button('登录')).toBeEnabled()
    await snapshot('dark-login')
  } finally {
    await app.close()
  }
})
