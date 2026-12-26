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
    await button('上传管理').click()
    await button('文件保留时间').click()
    await expect(page.getByLabel('本地保留时间')).toBeDisabled()
    await button('自动上传').click()
    await page.getByLabel('自动上传新导入的音频').check()
    await button('保存设置').click()
    await expect(page.getByRole('status')).toContainText('设置已保存')
    await button('暂停所有账号上传').click()
    await expect(button('恢复所有账号上传')).toBeEnabled()
    await button('资料库').click()
    await button('账号文件').click()
    await button('导入音频').click()
    await page.getByLabel('录音开始时间').fill('2026-12-17T14:00')
    await page.getByLabel('来源', { exact: true }).selectOption('voice_recorder')
    await button('确认导入').click()
    await expect(page.getByRole('status')).toContainText('已导入账号文件')
    await expect(page.getByRole('article')).toContainText('已暂停')
    await expect(button('重试上传')).toHaveCount(0)
    await button('查看上传进度').click()
    await button('暂停').click()
    await expect(button('上传管理')).toContainText('已暂停')
    await expect(page.getByRole('article').getByText('已暂停', { exact: true })).toBeVisible()
    await button('恢复所有账号上传').click()
    await button('恢复').click()
    await expect(page.getByText('当前没有上传任务')).toBeVisible({ timeout: 12000 })
    await button('查看账号文件').click()
    await expect(button('账号文件')).toHaveAttribute('aria-current', 'page')
    await button('服务器文件').click()
    await expect(page.locator('article')).toContainText('ear-synthetic.m4a')
    const search = page.getByLabel('搜索资料', { exact: true })
    await expect(search).toHaveAttribute('placeholder', '搜索已加载的文件')
    await expect(page.getByRole('listbox').getByRole('option', { selected: true })).toContainText(
      'ear-synthetic.m4a',
    )
    await expect(page.locator('article dt')).toHaveCount(0)
    await search.fill('不存在的文件')
    await expect(page.getByText('没有匹配的资料')).toBeVisible()
    await expect(button('下载到电脑')).toHaveCount(0)
    await button('清除筛选').click()
    await expect(button('下载到电脑')).toBeEnabled()
    await expect(readFile(join(profile, 'verified.m4a'))).rejects.toMatchObject({ code: 'ENOENT' })
    await button('详情').click()
    await expect(page.locator('article dt')).toHaveCount(14)
    await expect(page.locator('article')).toContainText('服务器保存时间')
    await button('刷新').click()
    await expect(button('详情')).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator('article dt')).toHaveCount(0)
    await button('下载到电脑').click()
    await expect(page.getByRole('status')).toContainText('文件已核对')
    await page.getByText('下载详情').click()
    await expect(page.locator('article code')).toContainText('SHA-256')
    expect(await readFile(join(profile, 'verified.m4a'))).toEqual(
      await readFile('tests/fixtures/ear-synthetic.m4a'),
    )
    await button('下载到电脑').click()
    await expect(page.getByRole('alert')).toContainText('目标文件已存在')
  } finally {
    await app.close()
  }
})
