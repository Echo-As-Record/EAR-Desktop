import { test, expect, _electron as electron } from '@playwright/test'

test('本机录音不随登录过期卸载，账号资料立即隐藏，停止后仍可核对本机副本', async () => {
  const app = await electron.launch({
    args: [
      '--user-data-dir=' + test.info().outputPath('local-recording'),
      '--use-fake-device-for-media-stream',
      'tests/fixtures/desktop.mjs',
    ],
    env: { ...process.env, EAR_FAKE_STATE: 'transfer' },
  })
  try {
    const page = await app.firstWindow()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('密码').fill('synthetic-only')
    await button('登录').click()
    await button('仅本机').click()
    await button('新建录音').click()
    await page.evaluate(() => {
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        value: async () => {
          const ctx = new AudioContext({ sampleRate: 16000 })
          const tone = ctx.createOscillator(),
            output = ctx.createMediaStreamDestination()
          tone.connect(output)
          tone.start()
          await ctx.resume()
          return output.stream
        },
      })
    })
    await button('开始录音').click()
    await expect(page.getByRole('timer')).not.toHaveText('00:00:00', { timeout: 8500 })
    await app.evaluate(() => {
      Date.now = () => Date.UTC(2099, 0, 2)
    })
    await page.evaluate(() => {
      Date.now = () => Date.UTC(2099, 0, 2)
      window.dispatchEvent(new Event('focus'))
    })
    await expect(button('账号文件')).toHaveCount(0)
    await expect(page.getByRole('alert')).toContainText('本机录音仍在继续')
    await button('停止录音').click()
    await expect(page.getByRole('status')).toContainText('录音已存到本机')
    await button('不登录，直接使用').click()
    await expect(page.locator('article')).toHaveCount(1)
    await expect(button('上传')).toHaveCount(0)
  } finally {
    await app.close()
  }
})
