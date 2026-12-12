export interface HanaNetworkFetchInit extends RequestInit {
  timeoutMs?: number
  maxResponseBytes?: number
  cacheTtlMs?: number
}

export interface HanaAppSdk {
  readonly dataDir: string
  readonly logger: {
    info(msg: string): Promise<void>
    warn(msg: string): Promise<void>
    error(msg: string): Promise<void>
  }
  readonly network: {
    fetch(input: string | URL, init?: HanaNetworkFetchInit): Promise<Response>
  }
  readonly routes: {
    register(registrar: (app: unknown) => void | Promise<void>): Promise<{ disposeAsync?: () => Promise<void> }>
  }
  readonly tools: {
    register(tool: {
      name: string
      description: string
      parameters: Record<string, unknown>
      sessionPermission?: Record<string, unknown>
      execute: (args: Record<string, unknown>) => unknown | Promise<unknown>
    }): Promise<{ disposeAsync?: () => Promise<void> }>
  }
}

export declare function defineApp(setup: (sdk: HanaAppSdk) => void | Promise<void>): unknown
