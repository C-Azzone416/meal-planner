declare module '*vendor/framebriar/adapters/browser/storage.mjs' {
  export function openDatabase(options: {
    indexedDB: IDBFactory
    name: string
    version: number
    timeoutMs: number
    signal?: AbortSignal
    upgrade(db: IDBDatabase, tx: IDBTransaction): void
  }): Promise<IDBDatabase>
  export function transact<T>(
    db: IDBDatabase,
    stores: string[],
    mode: 'readonly' | 'readwrite',
    body: (tx: IDBTransaction, done: (value: T) => void, fail: (error: Error) => void) => void,
    options: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<T | undefined>
}
