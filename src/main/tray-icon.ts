import { deflateSync } from 'node:zlib'

function chunk(type: string, data: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from(type, 'ascii'), data])
  let crc = 0xffffffff
  for (const byte of payload) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  return Buffer.concat([length, payload, checksum])
}

export function trayIconPng(): Buffer {
  const size = 16, stride = size * 4 + 1 // Each row starts with PNG filter byte 0.
  const header = Buffer.alloc(13), pixels = Buffer.alloc(size * stride)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 6 // RGBA
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const corner = Math.hypot(Math.max(0, Math.abs(x - 7.5) - 4.5), Math.max(0, Math.abs(y - 7.5) - 4.5))
      const dot = Math.hypot(x - 7.5, y - 7.5) <= 3
      pixels.set([...(dot ? [255, 255, 255] : [37, 99, 235]),
        Math.round(255 * Math.max(0, Math.min(1, 3.5 - corner)))], y * stride + 1 + x * 4)
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}
