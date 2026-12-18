import { TEST_INSTANCE, TEST_ORIGIN, type Snapshot } from '../../contracts/desktop'

type Endpoint = { origin: string; instanceId: string }
type Build = { channel: 'development' } | { channel: 'release'; production: Endpoint }

// Set only by the build. Never read production trust from a server response,
// a renderer, or an environment variable. Server #115 is still pending.
export const build: Build = { channel: 'development' }
export function profileFor(config: Build) {
  if (config.channel === 'development')
    return {
      directory: 'desktop-dev0-1',
      defaultTarget: { origin: TEST_ORIGIN, instanceId: TEST_INSTANCE },
    }
  const { origin, instanceId } = config.production
  if (
    !origin.startsWith('https://') ||
    new URL(origin).origin !== origin ||
    origin === TEST_ORIGIN ||
    instanceId === TEST_INSTANCE ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(instanceId)
  )
    throw new Error('正式版目标不能使用测试服务或空配置。')
  return { directory: 'desktop-release', defaultTarget: config.production }
}

export function environmentFor(
  origin: string,
  instanceId: string,
  config: Build = build,
): Snapshot['environment'] {
  if (origin === TEST_ORIGIN && instanceId === TEST_INSTANCE) return 'staging'
  if (
    config.channel === 'release' &&
    origin === config.production.origin &&
    instanceId === config.production.instanceId &&
    origin !== TEST_ORIGIN &&
    instanceId !== TEST_INSTANCE
  )
    return 'production'
  return 'unverified'
}
