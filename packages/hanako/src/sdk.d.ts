export declare const hana: {
  ready(): Promise<unknown> | void
  api: {
    fetch(path: string, init?: RequestInit): Promise<Response>
  }
  theme: {
    getSnapshot(): { theme?: string; appearance?: 'light' | 'dark' } | null
    subscribe(cb: (snap: { theme?: string; appearance?: 'light' | 'dark' }) => void): () => void
  }
  external: {
    open(input: { url: string }): Promise<unknown>
  }
  clipboard: {
    writeText(input: { text: string }): Promise<unknown>
  }
  cards: {
    open(cardId: string): Promise<unknown>
  }
}
