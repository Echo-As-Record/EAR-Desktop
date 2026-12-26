// Only the host knows the selected service and the scope of persisted drafts.
export async function request(operation, ...args) {
  const reply = await window.lab[operation](...args)
  if (!reply.ok) throw Object.assign(new Error(reply.code), reply)
  return reply.value
}

const messages = new Map([
  ['module-disabled', '应用已停用'],
  ['permission-denied', '未获得所需授权'],
  ['service-unavailable', '服务暂时不可用'],
  ['app-revision-mismatch', '交付已变更，请重读目录'],
  ['policy-conflict', '其他客户端已修改授权，请刷新目录'],
  ['revision-conflict', '版本冲突，已保留草稿'],
  ['validation-error', '提交内容未通过校验，请检查输入。'],
  ['request-id-conflict', '请求标识冲突，已停止重试。'],
  ['generation-running', '已有生成任务，请刷新查看进度。'],
])

export function errorText(error) {
  return messages.get(error.code) ?? '请求未完成，请重新检查模拟服务'
}

export function locked(error) {
  return [401, 403, 404].includes(error.status) || error.code === 'app-revision-mismatch'
}
