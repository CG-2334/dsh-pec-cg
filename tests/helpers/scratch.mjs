/**
 * Test scratch directories live inside the repository (`<repo>/.tmp/`, gitignored)
 * instead of the OS temp dir: artifacts and build leftovers must not spill outside
 * the workspace.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.tmp')

export function mkScratch(prefix = 'scratch-') {
  fs.mkdirSync(ROOT, { recursive: true })
  const dir = path.join(ROOT, `${prefix}${crypto.randomBytes(3).toString('hex')}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Remove a scratch dir, ignoring the "still held open" case (Chrome profiles). */
export function rmScratch(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {
    /* background process still holds it; .tmp/ is gitignored */
  }
}
