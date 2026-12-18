import type { Account, Metadata, Receipt } from '../../contracts/desktop'
import type { Identity } from '../identity'
import type { RawStore } from '../raw-data'
export { UploadQueue, QueueError, type QueuePort } from './queue'
export { runRetention } from './retention'
export { TransferPolicy, type TransferPolicyPort, type PolicyChange } from './policy'

export class TransferError extends Error {
  constructor(
    message: string,
    readonly code: 'transfer' | 'paused' | 'integrity' = 'transfer',
  ) {
    super(message)
  }
}

export class Transfer {
  constructor(
    private readonly identity: Identity,
    private readonly store: RawStore,
    private readonly api: {
      upload(
        token: string,
        meta: Metadata,
        path: string,
        signal?: AbortSignal,
        onBytes?: (sent: number) => void,
      ): Promise<Receipt>
    },
  ) {}

  async send(account: Account, id: string, signal: AbortSignal, onBytes: (sent: number) => void) {
    signal.throwIfAborted()
    await this.store.withUpload(account, id, async ({ metadata, path }) => {
      if (metadata.id !== id) {
        throw new TransferError('本地原件校验失败，未发送。请核对原始文件。', 'integrity')
      }
      signal.throwIfAborted()
      const receipt = await this.identity.authorized(account, (token) => {
        signal.throwIfAborted()
        return this.api.upload(token, metadata, path, signal, onBytes)
      })
      signal.throwIfAborted()
      if (
        receipt.id !== id ||
        receipt.file_size_bytes !== metadata.file_size_bytes ||
        receipt.sha256 !== metadata.sha256 ||
        !Number.isFinite(Date.parse(receipt.uploaded_at))
      ) {
        throw new TransferError('回执与原件不一致，已保留本地副本。', 'integrity')
      }
      this.store.confirm(account, receipt)
    })
  }
}
