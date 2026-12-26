import { test, expect, _electron as electron } from '@playwright/test'

test('内置麦克风：权限取消、拒绝、合成音源录制、共用账号存储和上传', async () => {
  const app = await electron.launch({
    args: [
      '--user-data-dir=' + test.info().outputPath('mic-profile'),
      '--use-fake-device-for-media-stream',
      'tests/fixtures/desktop.mjs',
    ],
    env: { ...process.env, EAR_FAKE_STATE: 'mic' },
  })
  try {
    const page = await app.firstWindow()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const preview = async (name: string) => {
      if (process.env.EAR_UI_PREVIEW === '1')
        await page.screenshot({
          path: `.cache/ui-check/${name}.png`,
          scale: 'css',
          animations: 'disabled',
        })
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('密码').fill('synthetic-only')
    await button('登录').click()
    await button('录音与导入').click()
    await expect(page.locator('.rec-peaks line')).toHaveCount(0)
    await preview('capture-ready')
    await button('导入音频').click()
    await expect(button('选择 M4A 文件')).toBeEnabled()
    await preview('capture-import')
    await button('麦克风录音').click()
    await button('录音与导入设置').click()
    await page.getByLabel('允许麦克风录音').uncheck()
    await page.getByLabel('录音分段时长').selectOption('5')
    await button('保存设置').click()
    await button('麦克风录音').click()
    await expect(button('开始录音')).toHaveCount(0)
    await expect(button('前往设置开启')).toBeEnabled()
    expect(await page.evaluate(() => window.ear.micBegin('account'))).toMatchObject({ ok: false })
    await button('前往设置开启').click()
    await expect(page.getByLabel('录音分段时长')).toHaveValue('5')
    await page.getByLabel('允许麦克风录音').check()
    await button('保存设置').click()
    await page.evaluate(() => {
      let first = true
      // Never touch a hardware input, even on the permission-denied path.
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        value: async () => {
          if (first) {
            first = false
            throw new DOMException('test denied', 'NotAllowedError')
          }
          const context = new AudioContext({ sampleRate: 16000 })
          const tone = context.createOscillator()
          const output = context.createMediaStreamDestination()
          // Exercise the level history with real changes in a synthetic input.
          const gain = context.createGain()
          gain.gain.setValueCurveAtTime(
            [
              0.03, 0.5, 0.08, 0.35, 0.7, 0.1, 0.04, 0.4, 0.8, 0.12, 0.1, 0.32, 0.03, 0.13, 0.5,
              0.1, 0.3, 0.12,
            ],
            context.currentTime,
            1.8,
          )
          tone.connect(gain).connect(output)
          tone.start()
          await context.resume()
          return output.stream
        },
      })
    })
    await button('开始录音').click()
    await expect(page.getByRole('alert')).toContainText('取消')
    await button('开始录音').click()
    await expect(page.getByRole('alert')).toContainText('权限')
    await expect(page.locator('article')).toHaveCount(0)
    await button('开始录音').click()
    await expect(page.getByRole('timer')).not.toHaveText('00:00:00', { timeout: 8500 })
    await expect(button('账号菜单')).toBeDisabled()
    await expect(page.locator('.rec-peaks line').first()).toBeAttached()
    await expect(page.getByLabel('保存到', { exact: true })).toBeDisabled()
    await expect(button('录音与导入设置')).toBeDisabled()
    if (process.env.EAR_UI_PREVIEW === '1') {
      await expect(page.locator('.rec-peaks line').nth(19)).toBeAttached()
      await preview('recording')
      await page.emulateMedia({ colorScheme: 'dark' })
      await preview('recording-dark')
      await page.emulateMedia({ colorScheme: 'light' })
    }
    await button('停止录音').click()
    await expect(page.getByRole('status')).toHaveText('录音已存入账号文件')
    const result = await page.evaluate(() => window.ear.state())
    if (!result.ok) throw new Error(result.error)
    const item = result.value.items[0]!
    expect(item).toMatchObject({
      capture: { collectorId: 'microphone', segment: 1 },
      metadata: { type: 'audio', source_type: 'microphone', media_type: 'audio/wav', format: null },
      receipt: null,
    })
    expect(Object.keys(item.metadata)).toHaveLength(14)
    expect(item.metadata.file_size_bytes).toBeGreaterThan(44)
    expect(result.value.collectors.recording).toBe(false)
    await page.getByLabel('筛选来源').selectOption('microphone')
    await button('上传').first().click()
    await expect(page.getByRole('status')).toHaveText('上传成功')
    await page.getByText(/上传详情/).click()
    await expect(button('重新上传')).toBeVisible()
    // Keep the window open only on the second close, after native drain has
    // finished. This tests the real close event without shutting down Playwright.
    await button('仅本机').click()
    await button('新建录音').click()
    await expect(page.getByLabel('保存到', { exact: true })).toHaveValue('local')
    await button('开始录音').click()
    await expect(page.getByRole('timer')).not.toHaveText('00:00:00', { timeout: 8500 })
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!
      window.once('close', () => {
        window.once('close', (event) => event.preventDefault())
      })
      window.close()
    })
    await expect(page.getByRole('status')).toHaveText('录音已存到本机')
    const saved = await page.evaluate(() => window.ear.state())
    if (!saved.ok) throw new Error(saved.error)
    expect(saved.value.collectors.recording).toBe(false)
    expect(saved.value.localItems[0]?.metadata.file_size_bytes).toBeGreaterThanOrEqual(32044)
  } finally {
    await app.close()
  }
})
