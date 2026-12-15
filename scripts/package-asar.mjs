import assert from 'node:assert/strict'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

function withAsarMember(asarPath, relativePosixPath, visit) {
  const segments = relativePosixPath.split('/')
  assert.ok(segments.every(part => part && part !== '.' && part !== '..' && !part.includes('\\')), 'Expected a relative POSIX ASAR path')
  const fd = openSync(asarPath, 'r')
  try {
    const size = fstatSync(fd).size
    const read = (length, offset) => {
      assert.ok(Number.isSafeInteger(length) && Number.isSafeInteger(offset) && length >= 0 && offset >= 0
        && length <= size - offset, 'Invalid ASAR bounds')
      const buffer = Buffer.alloc(length)
      assert.equal(readSync(fd, buffer, 0, length, offset), length, 'Truncated ASAR')
      return buffer
    }
    const pickle = read(16, 0)
    const [sizePayload, headerSize, headerPayload, jsonLength] = [0, 4, 8, 12].map(i => pickle.readUInt32LE(i))
    const fileBase = 8 + headerSize
    assert.ok(sizePayload === 4 && headerPayload === headerSize - 4 && jsonLength <= headerPayload - 4
      && jsonLength > 0 && jsonLength <= 16 * 1024 * 1024 && fileBase <= size, 'Invalid ASAR Pickle header')
    let node = JSON.parse(read(jsonLength, 16).toString('utf8'))
    for (const part of segments) {
      if (!node?.files || !Object.hasOwn(node.files, part)) return visit(undefined)
      node = node.files[part]
    }
    return visit(node, read, fileBase)
  } finally {
    closeSync(fd)
  }
}

export function hasAsarMember(asarPath, relativePosixPath) {
  return withAsarMember(asarPath, relativePosixPath, node => node !== undefined)
}

export function hasNonEmptyAsarFile(asarPath, relativePosixPath) {
  return withAsarMember(asarPath, relativePosixPath, (node, read, fileBase) => {
    if (!node || node.files || node.unpacked || typeof node.offset !== 'string' || !/^[0-9]+$/.test(node.offset)) return false
    if (!Number.isSafeInteger(node.size) || node.size < 1) return false
    read(1, fileBase + Number(node.offset))
    read(1, fileBase + Number(node.offset) + node.size - 1)
    return true
  })
}

export function readAsarJson(asarPath, relativePosixPath) {
  return withAsarMember(asarPath, relativePosixPath, (node, read, fileBase) => {
    assert.ok(node, 'Missing ASAR member: ' + relativePosixPath)
    assert.ok(!node.unpacked && typeof node.offset === 'string' && /^[0-9]+$/.test(node.offset),
      'Expected an embedded ASAR file: ' + relativePosixPath)
    assert.ok(Number.isSafeInteger(node.size) && node.size >= 2 && node.size <= 64 * 1024,
      'Invalid ASAR JSON member size: ' + relativePosixPath)
    return JSON.parse(read(node.size, fileBase + Number(node.offset)).toString('utf8'))
  })
}
