import { describe, expect, it } from 'vitest'
import { eligibleTarget, project } from '../../src/ui/apps/markdownTree'

// Self-contained synthetic examples. No optional preview checkout or service needed.
describe('应用正文只读投影', () => {
  it('区分实体、换行、硬换行与段落，编辑用原文不被替换', () => {
    const source = '甲&amp;&#10;乙\r\n丙  \r丁\n\n**总结**'
    expect(project(source)).toEqual({
      type: 'document',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: '甲&\n乙' },
            { type: 'soft_break' },
            { type: 'text', value: '丙' },
            { type: 'hard_break' },
            { type: 'text', value: '丁' },
          ],
        },
        {
          type: 'paragraph',
          children: [{ type: 'strong', children: [{ type: 'text', value: '总结' }] }],
        },
      ],
    })
  })

  it('保留分组、标题、列表顺序和引用层级', () => {
    expect(project('## 摘要\n\n> 3. `读`\n> 4. *写*\n\n---').children).toEqual([
      { type: 'heading', level: 2, children: [{ type: 'text', value: '摘要' }] },
      {
        type: 'blockquote',
        children: [
          {
            type: 'ordered_list',
            start: 3,
            children: [
              {
                type: 'item',
                children: [{ type: 'paragraph', children: [{ type: 'code', value: '读' }] }],
              },
              {
                type: 'item',
                children: [
                  {
                    type: 'paragraph',
                    children: [{ type: 'emphasis', children: [{ type: 'text', value: '写' }] }],
                  },
                ],
              },
            ],
          },
        ],
      },
      { type: 'thematic_break' },
    ])
  })

  it('原始 HTML 和带语言标记的代码块仅保留字面内容', () => {
    const html = '<script>window.ear.logout(true)</script>'
    expect(project(`内容 <b>item.*</b>\n\n${html}\n\n\`\`\`js\n${html}\n\`\`\``).children).toEqual([
      { type: 'paragraph', children: [{ type: 'text', value: '内容 <b>item.*</b>' }] },
      { type: 'literal_block', value: html },
      { type: 'code_block', value: html + '\n' },
    ])
    expect(project('```\n```\n\n```\n\n```').children).toEqual([
      { type: 'code_block', value: '' },
      { type: 'code_block', value: '\n' },
    ])
  })

  it('不保留图片与包裹图片的链接地址，图片说明只呈现文字', () => {
    const input =
      '[**![合成  \n说明](https://image.invalid)**](https://example.invalid) ![][i]\n\n[i]: https://example.invalid/icon'
    expect(project(input).children).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'strong', children: [{ type: 'text', value: '合成 说明' }] },
          { type: 'text', value: ' ［图片］' },
        ],
      },
    ])
  })

  it('仅为合规 HTTPS 链接保留候选目标；裸地址和禁用协议没有操作语义', () => {
    const target = 'HTTPS://example.invalid/path?a=1&b=2'
    const result = project(
      `[参考][x] [本地](file:///local) [启动](javascript:run) https://example.invalid\n\n[x]: ${target}`,
    )
    expect(result.children).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'link', target, children: [{ type: 'text', value: '参考' }] },
          { type: 'text', value: ' 本地 启动 https://example.invalid' },
        ],
      },
    ])
  })

  it.each([
    'http://example.invalid',
    'https:///missing',
    '//example.invalid',
    'https://user@example.invalid',
    'https://@example.invalid',
    'https://example.invalid:65536',
    'https://example.invalid/a b',
    'https://example.invalid/a\\b',
    'https://example.invalid/\n',
    'https://example.invalid:',
    'https://bad..host',
    'https://example.invalid/\u0000',
    'ear://record/1',
  ])('拒绝不明确的目标 %j', (target) => {
    expect(eligibleTarget(target)).toBe(false)
  })

  it('长文不截断；触发大小或嵌套限制时交由组件回退整篇原文', () => {
    const prefix = '🧪'.repeat(10000)
    expect(project(prefix + ' **结尾**').children).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: prefix + ' ' },
          { type: 'strong', children: [{ type: 'text', value: '结尾' }] },
        ],
      },
    ])
    expect(() => project('x'.repeat(262145))).toThrow(RangeError)
    expect(() => project('> '.repeat(66) + '末尾')).toThrow(RangeError)
  })
})
