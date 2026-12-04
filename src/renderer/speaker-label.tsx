import type { EarRecord } from '../shared/ear.js'

export function SpeakerLabel({ item }: { item: EarRecord }) {
  const speaker = item.speaker
  if (!speaker) return null
  if (speaker.state === 'unavailable') return <p className="muted">暂无法获取说话人归属证据</p>
  if (speaker.state === 'unverified') return <p className="muted">说话人归属暂未核实</p>
  return <p aria-label="说话人归属">
    说话人：<bdi>{speaker.name?.trim() || '匿名说话人'}</bdi>
  </p>
}
