const player = document.querySelector('video')
const error = document.querySelector('[role="alert"]')
const source = new URLSearchParams(location.search).get('video')

function showError() {
  player.hidden = true
  error.hidden = false
}

player.addEventListener('error', showError, { once: true })
if (source?.startsWith('file:')) {
  player.src = source
  void player.play().catch(() => {})
} else showError()
