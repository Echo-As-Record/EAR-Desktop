const prompt = document.querySelector('.prompt')
const title = document.querySelector('#meeting-title')
const record = document.querySelector('.record')
const dismiss = document.querySelector('.dismiss')
const error = document.querySelector('.error')

function showError(message) {
  error.textContent = message
  error.hidden = false
}

async function loadContext() {
  try {
    const { provider } = await window.meetingPrompt.context()
    title.textContent = provider === 'tencent' ? '检测到腾讯会议' : '检测到飞书会议'
    record.disabled = false
  } catch {
    showError('暂时无法读取会议。')
  }
}

async function respond(choice) {
  if (prompt.hasAttribute('aria-busy')) return
  prompt.setAttribute('aria-busy', 'true')
  error.hidden = true
  try {
    await window.meetingPrompt.respond(choice)
  } catch (failure) {
    prompt.removeAttribute('aria-busy')
    const message = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : ''
    showError(/^[\u3400-\u9fff]/.test(message) ? message : '操作失败，请重试。')
  }
}

record.addEventListener('click', () => { void respond('confirm') })
dismiss.addEventListener('click', () => { void respond('skip') })
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault()
    void respond('skip')
  }
})
void loadContext()
