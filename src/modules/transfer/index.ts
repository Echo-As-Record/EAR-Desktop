import type { Metadata, Receipt } from '../../contracts/desktop'
import type { Identity } from '../identity'
import type { RawStore } from '../raw-data'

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
    private readonly api: { upload(token: string, meta: Metadata, path: string): Promise<Receipt> },
  ) {}

  async send(id: string) {
    const account = this.identity.account()
    const { metadata, path } = await this.store.verified(account, id)
    if (metadata.id !== id) {
      throw new TransferError('本地原件校验失败，未发送。请核对原始文件。', 'integrity')
    }
    const receipt = await this.identity.authorized(account, (token) =>
      this.api.upload(token, metadata, path),
    )
    if (
      receipt.id !== id ||
      receipt.file_size_bytes !== metadata.file_size_bytes ||
      receipt.sha256 !== metadata.sha256 ||
      !Number.isFinite(Date.parse(receipt.uploaded_at))
    ) {
      throw new TransferError('回执与原件不一致，已保留本地副本。', 'integrity')
    }
    this.store.confirm(account, receipt)
  }
}
