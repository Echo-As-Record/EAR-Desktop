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
    await button('本机资料').click()
    await button('导入 M4A').click()
    await page.getByLabel('录音开始时间').fill('2026-12-17T14:00')
    await page.getByLabel('来源', { exact: true }).selectOption('voice_recorder')
    await button('保存到本地').click()
    await button('改名').click()
    await page.getByLabel('展示名').fill('合成样本 A')
    await button('保存名称').click()
    await expect(page.getByText('合成样本 A', { exact: true })).toBeVisible()
    await page.getByLabel('搜索资料').fill('无结果')
    await expect(page.locator('article')).toHaveCount(0)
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
    await expect(button('账号资料')).toBeVisible()
    await expect(page.locator('article')).toHaveCount(0)
    await button('本机资料').click()
    await button('转入并上传').click()
    await expect(button('转入并上传')).toBeEnabled()
    await button('转入并上传').click()
    await expect(button('重试上传')).toBeVisible()
    await expect(page.getByRole('alert')).toContainText('已转入账号')
    await button('重试上传').click()
    await page.getByText(/查看回执/).click()
    await expect(button('重传验证')).toBeVisible()
    await button('本机资料').click()
    await expect(page.locator('article')).toHaveCount(0)
    await button('账号资料').click()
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
