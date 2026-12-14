export type McpClient = 'codex' | 'claude'
export type McpConfig = { executable: string; origin: string; codex: string; claude: string }
export type McpCheck = 'found' | 'empty' | 'more' | 'not_signed_in' | 'unavailable' | 'failed' | 'denied' | 'busy'

export interface McpBridge {
  mcpConfig(): Promise<McpConfig | null>
  copyMcp(client: McpClient): Promise<boolean>
  checkMcp(): Promise<McpCheck>
}
