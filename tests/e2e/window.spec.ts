import { test, expect, _electron as electron } from '@playwright/test'

test('启动本地 React 窗口，不暴露 Node 或特权接口', async () => {
  const desktop = await electron.launch({
    args: ['--user-data-dir=' + test.info().outputPath('profile'), '.'],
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
  } finally {
    await desktop.close()
  }
})
