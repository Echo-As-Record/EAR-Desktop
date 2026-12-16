import { writeFile } from 'node:fs/promises'
import { connectionOrigin } from '../dist/main/ear-api.js'

function configuredOrigin(name) {
  const value = process.env[name]?.trim()
  const origin = value ? connectionOrigin(value) : null
  if (value && origin === null) {
    throw new Error(name + ' must be an HTTPS origin without credentials, a path, a query, or a fragment.')
  }
  return origin
}

const origin = configuredOrigin('EAR_DESKTOP_API_URL')
const dialogueTransport = process.env.EAR_DESKTOP_DIALOGUE_TRANSPORT?.trim() || 'api'
if (!['api', 'earlink'].includes(dialogueTransport) || (dialogueTransport === 'earlink' && !origin)) {
  throw new Error('Choose api or earlink. EarLink requires EAR_DESKTOP_API_URL.')
}
const ingestOrigin = configuredOrigin('EAR_DESKTOP_INGEST_URL')
await writeFile(new URL('../dist/main/ear-cloud.json', import.meta.url), JSON.stringify({ origin, ingestOrigin, dialogueTransport }))

const defaultRelay = 'https://relay.mythlink.cn:30000'
const relayVariable = 'EAR_DESKTOP_EARLINK_RELAY_URL'
const relay = process.env[relayVariable] === undefined ? defaultRelay : configuredOrigin(relayVariable)
const relayQuicPort = process.env.EAR_DESKTOP_EARLINK_RELAY_QUIC_PORT?.trim() || null
if (relayQuicPort && (!relay || !/^[0-9]{1,5}$/.test(relayQuicPort) || Number(relayQuicPort) < 1 || Number(relayQuicPort) > 65535)) {
  throw new Error('EAR_DESKTOP_EARLINK_RELAY_QUIC_PORT requires a relay URL and a port between 1 and 65535.')
}
await writeFile(new URL('../dist/main/earlink-config.json', import.meta.url), JSON.stringify({
  relay, relayQuicPort: relayQuicPort ? Number(relayQuicPort) : relay === defaultRelay ? 30001 : null,
}))
