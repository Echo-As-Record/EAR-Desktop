import { test, expect, _electron as electron } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

test('授权后新文件自动入队、暂停恢复、查询详情与校验另存', async () => {
  const profile = test.info().outputPath('profile')
  const app = await electron.launch({
    args: ['--user-data-dir=' + profile, 'tests/fixtures/desktop.mjs'],
    env: { ...process.env, EAR_FAKE_STATE: 'transfer' },
  })
  try {
    const page = await app.firstWindow()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.getByLabel('用户名').fill('test_user')
    await page.getByLabel('密码').fill('synthetic-only')
    await button('登录').click()
    await button('传输中心').click()
    await button('本地保存').click()
    await expect(page.getByLabel('本地保留期限')).toBeDisabled()
    await button('接收方').click()
    await page.getByLabel('文件导入自动上传').check()
    await button('保存传输设置').click()
    await expect(page.getByRole('status')).toContainText('设置已保存')
    await button('全部暂停').click()
    await expect(button('全部恢复')).toBeEnabled()
    await button('账号资料').click()
    await button('选择 M4A 文件').click()
    await page.getByLabel('录音开始时间').fill('2026-12-17T14:00')
    await page.getByLabel('来源', { exact: true }).selectOption('voice_recorder')
    await button('保存到本地').click()
    await expect(page.getByRole('status')).toContainText('已保存到本地')
    await button('传输中心').click()
    await button('暂停').click()
    await expect(page.getByText('已暂停', { exact: true })).toBeVisible()
    await button('全部恢复').click()
    await button('恢复').click()
    await expect(page.getByText('暂无待上传任务')).toBeVisible({ timeout: 12000 })
    await button('服务器上的原始数据').click()
    await expect(page.locator('article')).toContainText('ear-synthetic.m4a')
    await button('详情').click()
    await expect(page.locator('article dt')).toHaveCount(14)
    await button('下载原件').click()
    await expect(page.getByRole('status')).toContainText('SHA-256 校验通过')
    expect(await readFile(join(profile, 'verified.m4a'))).toEqual(
      await readFile('tests/fixtures/ear-synthetic.m4a'),
    )
    await button('下载原件').click()
    await expect(page.getByRole('alert')).toContainText('目标文件已存在')
    await button('账号资料').click()
    await button('关联记录').click()
    await expect(button('服务器记录')).toHaveAttribute('aria-current', 'page')
    await expect(page.getByText('暂无记录', { exact: true })).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(0)
  } finally {
    await app.close()
  }
})
