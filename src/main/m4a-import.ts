import { open } from 'node:fs/promises'

export const maxImportBytes = 256 * 1024 * 1024

type Box = { type: string; data: number; end: number }
const unixEpochInMp4 = 2_082_844_800n

function creationTime(header: Buffer, now: Date): string | undefined {
  const seconds = header[0] === 0 ? BigInt(header.readUInt32BE(4)) : header.readBigUInt64BE(4)
  if (seconds <= unixEpochInMp4 || seconds === 0xffffffffn || seconds === 0xffffffffffffffffn) return
  const millis = Number(seconds - unixEpochInMp4) * 1000
  if (millis <= now.getTime()) return new Date(millis).toISOString()
}

// Read just the ISO BMFF headers and movie metadata, not the media payload.
// This is a container check, not a full decode or a guarantee of codec support.
export async function readM4a(file: string, now: Date): Promise<{ durationMs: number; createdAt?: string }> {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    if (size > maxImportBytes) throw new Error('M4A 文件不能超过 256 MiB。')
    let remaining = 4096
    function invalid(): never { throw new Error('无法读取有效的 M4A 音频或时长。') }

    async function read(offset: number, length: number): Promise<Buffer> {
      const buffer = Buffer.alloc(length)
      if ((await handle.read(buffer, 0, length, offset)).bytesRead !== length) invalid()
      return buffer
    }

    async function* boxes(start: number, end: number): AsyncGenerator<Box> {
      while (start < end) {
        if (--remaining < 0 || end - start < 8) invalid()
        const header = await read(start, 8)
        const length = header.readUInt32BE(0)
        const headerSize = length === 1 ? 16 : 8
        if (end - start < headerSize) invalid()
        const boxSize = length === 1 ? Number((await read(start + 8, 8)).readBigUInt64BE())
          : length === 0 ? end - start : length
        if (boxSize < headerSize || boxSize > end - start) invalid()
        yield { type: header.toString('latin1', 4, 8), data: start + headerSize, end: start + boxSize }
        start += boxSize
      }
    }

    let fileType = false
    let hasMedia = false
    let movie: Box | undefined
    for await (const box of boxes(0, size)) {
      if (box.type === 'ftyp' && box.end - box.data >= 8 && (box.end - box.data) % 4 === 0) fileType = true
      if (box.type === 'mdat' && box.end > box.data) hasMedia = true
      if (box.type === 'moov') movie = box
    }
    if (!fileType || !hasMedia || !movie) invalid()

    let durationMs = 0
    let hasAudio = false
    let movieCreatedAt: string | undefined
    let audioCreatedAt: string | undefined
    for await (const box of boxes(movie.data, movie.end)) {
      if (box.type === 'mvhd') {
        if (box.end - box.data < 100) invalid()
        const header = await read(box.data, 32)
        const version = header[0]
        if (version !== 0 && (version !== 1 || box.end - box.data < 112)) invalid()
        const timescale = header.readUInt32BE(version === 0 ? 12 : 20)
        const duration = version === 0 ? BigInt(header.readUInt32BE(16)) : header.readBigUInt64BE(24)
        if (timescale === 0 || duration === (version === 0 ? 0xffffffffn : 0xffffffffffffffffn)) invalid()
        durationMs = Math.round(Number(duration) / timescale * 1000)
        movieCreatedAt = creationTime(header, now)
      }
      if (box.type === 'trak' && !audioCreatedAt) {
        for await (const track of boxes(box.data, box.end)) {
          if (track.type !== 'mdia') continue
          let audio = false
          let createdAt: string | undefined
          for await (const media of boxes(track.data, track.end)) {
            if (media.type === 'hdlr' && media.end - media.data >= 24
              && (await read(media.data + 8, 4)).toString('latin1') === 'soun') audio = true
            if (media.type === 'mdhd' && media.end - media.data >= 24) {
              const header = await read(media.data, 12)
              if (header[0] === 0 || (header[0] === 1 && media.end - media.data >= 36)) {
                createdAt = creationTime(header, now)
              }
            }
          }
          if (audio) {
            hasAudio = true
            audioCreatedAt ??= createdAt
          }
        }
      }
    }
    if (!hasAudio || !Number.isSafeInteger(durationMs) || durationMs <= 0) invalid()
    return { durationMs, createdAt: audioCreatedAt ?? movieCreatedAt }
  } finally {
    await handle.close()
  }
}
