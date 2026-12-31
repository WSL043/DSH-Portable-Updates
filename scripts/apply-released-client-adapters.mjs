import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { compareVersions, isValidSemVer } from './build-core-index.mjs'

const releasedShell = 'b9939941f7f064d86a47e3989b5716cc558834c7'
const adapterFloor = '0.2.2-rc.2'
const reviewedAdapters = 'fd2b741455fba0f13c2aedd8811b6cfc8bde5164'
const released0921 = '4010c1a03265cf60a6a84ff935d279471a5baa24'
const reviewedLoopbackAdapter = 'a3e4d01bb314e687d32c4c181e3ea723b8a7f613'
const released0926 = '2ec4635b1b0ccbdd995c53fe25dfead8f283cdee'
const reviewedPermissionLocalization041 = 'c56d3222aa67c0cb2bfca753e0a80277a8d68fcb'
const files = [
  'desktop-bridge/lib/client.js',
  'scripts/patch-account-login.mjs',
  'scripts/patch-loopback-connection.mjs',
  'scripts/patch-native-boot-handoff.mjs',
  'scripts/patch-native-settings-command.mjs',
  'scripts/patch-permission-localization.mjs',
  'scripts/patch-portable-hero-context.mjs',
  'scripts/patch-session-export-ui.mjs',
  'scripts/patch-theme-bootstrap.mjs',
  'scripts/verify-runtime.mjs',
]

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim()
const { dsh } = JSON.parse(await readFile(process.argv[2], 'utf8'))
const shell = git('rev-parse', 'HEAD')

function applyAdapters(source, files) {
  git('fetch', '--quiet', '--no-tags', '--depth=1', 'https://github.com/WSL043/DSH-Portable.git', source)
  git('restore', '--source', source, '--worktree', '--', ...files)
  console.log(JSON.stringify({ shell, core: dsh.version, adapterSource: source, files }))
}

if ((shell === releasedShell || shell === released0921 || shell === released0926) && !isValidSemVer(dsh?.version)) {
  throw new Error('Invalid locked core version')
}
if (shell === releasedShell) {
  if (compareVersions(dsh.version, adapterFloor) >= 0) {
    // Discovery binds each official release. The same reviewed adapters go
    // through preflight and platform smoke for each new candidate.
    applyAdapters(reviewedAdapters, files)
  }
} else if (shell === released0921 && compareVersions(dsh.version, '0.2.3-alpha.4') >= 0) {
  // The core build needs the reviewed seam change, not a rebuilt Portable shell.
  applyAdapters(reviewedLoopbackAdapter, ['scripts/patch-loopback-connection.mjs'])
} else if (shell === released0926 && compareVersions(dsh.version, '0.4.1-alpha.1') >= 0) {
  // 0.4.1+ unifies permission localization onto PermissionModeRegistry in minified client bundles.
  applyAdapters(reviewedPermissionLocalization041, ['scripts/patch-permission-localization.mjs'])
}
