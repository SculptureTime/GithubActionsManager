import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ReactNode } from 'react'

export type DshCredentialKey = string & { readonly __brand?: 'CredentialKey' }

export interface DshApiKeyRecord {
  readonly kind: 'api-key'
  readonly key?: string
}

export interface DshCredentialProvider {
  readRecord(key: DshCredentialKey): Promise<DshApiKeyRecord | { readonly kind: 'grant'; readonly payload: unknown } | undefined>
  modifyRecord(
    key: DshCredentialKey,
    mutate: (current: unknown) => Promise<DshApiKeyRecord | undefined>,
  ): Promise<unknown>
  deleteRecord(key: DshCredentialKey): Promise<void>
}

export interface DshConnectionRpcResult<T = unknown> {
  readonly ok: boolean
  readonly value?: T
  readonly error?: {
    readonly code: string
    readonly message: string
    readonly details: object
  }
}

export interface DshHostConnection {
  readonly rpc: {
    handle(
      channel: string,
      handler: (
        endpoint: string,
        payload: unknown,
        signal: AbortSignal,
        peer: unknown,
      ) => Promise<
        | { readonly ok: true; readonly value: unknown }
        | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly details: object } }
      >,
    ): () => Promise<void>
  }
  requestRejection?(request: IncomingMessage): number | undefined
}

export interface DshHostWebServer {
  register(route: {
    readonly kind: 'exact' | 'prefix'
    readonly path: string
    handler(req: IncomingMessage, res: ServerResponse): Promise<void> | void
  }): () => void
}

export interface DshClientConnection {
  readonly rpc: {
    call(channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<DshConnectionRpcResult>
  }
}

export interface DshToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: unknown, value: unknown): Array<{ type: 'text'; text: string }>
  }
  execute(args: unknown, exec: { readonly signal: AbortSignal }): Promise<unknown>
}

export type DshPreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string; displayReason?: { readonly en: string; readonly zh?: string } }

export interface DshToolExecution {
  readonly name: string
  readonly arguments: unknown
  readonly signal: AbortSignal
}

export interface DshHostContext {
  readonly credentials: DshCredentialProvider
  readonly connection: DshHostConnection
  readonly webServer: DshHostWebServer
  readonly tools: {
    register(definition: DshToolDefinition): () => void
  }
  readonly logger?: {
    info(fmt: string, ...args: unknown[]): void
    warn(fmt: string, ...args: unknown[]): void
  }
  effect(setup: () => (() => void | Promise<void>), label?: string): void
  on(
    event: 'tools/pre-execute',
    listener: (exec: DshToolExecution, next: () => Promise<DshPreToolDecision>) => Promise<DshPreToolDecision>,
  ): () => void
}

export interface DshClientSlots {
  inject(slotName: string, callback: () => unknown): () => void
  register<TProps = Record<string, unknown>>(
    options: {
      name: string
      id?: string
      key?: string
      order?: number
      label?: string | (() => string)
      inject?: () => Partial<TProps>
    },
    component: (props: TProps) => ReactNode,
  ): () => void
}

export interface DshClientContext {
  readonly slots: DshClientSlots
  readonly connection: DshClientConnection
  readonly layout: {
    selectPanel(id: string | null): void
  }
  effect(setup: () => (() => void), label?: string): void
}
