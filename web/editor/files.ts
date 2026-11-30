export interface PendingFile { id: string, page: string, file: File, kind: 'image' | 'attachment', anchor?: string, placeholder?: string, alt?: string, compareId?: string }
let connection: Promise<IDBDatabase> | undefined
function db() {
  if (!connection) connection = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('manuscript-pending-files', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('files', { keyPath: 'id' }).createIndex('page', 'page')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => { connection = undefined; reject(request.error) }
  })
  return connection
}
export async function storedFiles(page: string): Promise<PendingFile[]> {
  const handle = await db()
  return new Promise((resolve, reject) => {
    const req = handle.transaction('files').objectStore('files').index('page').getAll(page)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
export async function storeFile(file: PendingFile, remove = false) {
  const handle = await db()
  return new Promise<void>((resolve, reject) => {
    const tx = handle.transaction('files', 'readwrite')
    const store = tx.objectStore('files')
    if (remove) store.delete(file.id)
    else store.put(file)
    tx.oncomplete = () => resolve()
    tx.onabort = tx.onerror = () => reject(tx.error)
  })
}
