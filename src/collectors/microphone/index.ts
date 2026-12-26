import type { MicrophoneCollector } from '../../contracts/capture'

export function microphone(start: MicrophoneCollector['start']): MicrophoneCollector {
  return {
    manifest: {
      id: 'microphone',
      name: '麦克风',
      mode: 'continuous',
      permission: 'microphone',
      output: 'audio',
    },
    start,
  }
}
