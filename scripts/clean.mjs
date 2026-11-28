#!/usr/bin/env node
/** Remove generated build outputs so retired modules cannot survive into a release. */
import { rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
rmSync(join(root, 'lib'), { recursive: true, force: true })
rmSync(join(root, 'skills', 'dsh-task2docker-studio', 'scripts', 'lib'), { recursive: true, force: true })
