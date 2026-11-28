/**
 * Owner-only filesystem permissions for state and ephemeral credential files.
 * @module dsh-task2docker-studio/backend/permissions
 */

import { execFileSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { Task2DockerError } from './types.ts'

/**
 * Restrict a path to the current user. POSIX uses 0700/0600; Windows replaces the DACL, removes
 * inheritance, and grants only the current user. Unsupported or failed ACL changes stop the caller.
 * @param path - directory or regular file created by the plugin.
 * @param directory - whether the path is a directory.
 */
export function hardenPrivatePath(path: string, directory: boolean): void {
  if (process.platform !== 'win32') {
    chmodSync(path, directory ? 0o700 : 0o600)
    return
  }
  const user = process.env['USERDOMAIN'] && process.env['USERNAME']
    ? `${process.env['USERDOMAIN']}\\${process.env['USERNAME']}`
    : process.env['USERNAME']
  if (!user) throw new Task2DockerError(`Cannot restrict the Windows ACL for ${path}: the current user is unavailable.`)
  try {
    execFileSync('icacls', [path, '/reset'], { windowsHide: true, stdio: 'ignore' })
    execFileSync('icacls', [path, '/inheritance:r'], { windowsHide: true, stdio: 'ignore' })
    execFileSync('icacls', [path, '/grant:r', `${user}:${directory ? '(OI)(CI)F' : 'F'}`], { windowsHide: true, stdio: 'ignore' })
  } catch {
    throw new Task2DockerError(`Could not restrict the Windows ACL for ${path}. The operation was not completed.`)
  }
}
