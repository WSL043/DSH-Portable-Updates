import test from 'node:test'
import assert from 'node:assert/strict'
import { adaptCoreUpdateSmoke, adaptRuntimeVerifier } from '../scripts/adapt-runtime-verifier.mjs'

const source = `import {
  hasConversationPermissionLocalization,
  hasPermissionSettingsLocalization,
} from './patch-permission-localization.mjs'
assert.ok(hasConversationPermissionLocalization(readFileSync(conversationClientPath, 'utf8')))
`

test('published verifier uses both surfaces and requires an unchanged localized result', () => {
  const updated = adaptRuntimeVerifier(source)
  assert.ok(updated.includes("patchConversationPermissions(readFileSync(conversationClientPath, 'utf8'), readFileSync(permissionSettingsClientPath, 'utf8')) === readFileSync(conversationClientPath, 'utf8')"))
  assert.equal(adaptRuntimeVerifier(updated), updated)
  assert.ok(updated.includes('hasPermissionSettingsLocalization,'))
})

test('the read-only official verifier is used unchanged', () => {
  const native = `import { verifyPermissionLocalization } from './patch-permission-localization.mjs'
verifyPermissionLocalization(readFileSync(permissionSettingsClientPath, 'utf8'), readFileSync(conversationClientPath, 'utf8'))
`
  assert.equal(adaptRuntimeVerifier(native), native)
  assert.throws(() => adaptRuntimeVerifier(native.replace('conversationClientPath', 'otherPath')), /Unrecognized/)
})

test('unexpected or duplicate verifier seams fail instead of weakening qualification', () => {
  assert.throws(() => adaptRuntimeVerifier(source.replace('conversationClientPath', 'otherPath')), /Unrecognized/)
  assert.throws(() => adaptRuntimeVerifier(source + source), /Unrecognized/)
})

test('core update smoke adapts legacy unauthenticated fetch and preserves native multi-hop auth', () => {
  const legacy = "      const response = await fetch(new URL('/dsh-market/installed', status.url), { signal: AbortSignal.timeout(15000) })\n"
  const adapted = adaptCoreUpdateSmoke(legacy)
  assert.ok(adapted.includes("const login = await fetch(status.url, { redirect: 'manual'"))
  assert.equal(adaptCoreUpdateSmoke(adapted), adapted)

  const nativeMultiHop = [
    "      const authRes = await fetch(authUrl, { redirect: 'manual', headers: cookie ? { cookie } : undefined, signal: AbortSignal.timeout(15000) })",
    "      const response = await fetch(new URL('/dsh-market/installed', status.url), {",
    '        headers: cookie ? { cookie } : undefined,',
    '        signal: AbortSignal.timeout(15000),',
    '      })',
  ].join('\n')
  assert.equal(adaptCoreUpdateSmoke(nativeMultiHop), nativeMultiHop)
  const nativeCrlf = nativeMultiHop.replaceAll('\n', '\r\n')
  assert.equal(adaptCoreUpdateSmoke(nativeCrlf), nativeCrlf)

  assert.throws(() => adaptCoreUpdateSmoke(nativeMultiHop.replace('/dsh-market/installed', '/other')), /Unrecognized/)
  assert.throws(() => adaptCoreUpdateSmoke(nativeMultiHop + '\n' + nativeMultiHop), /Unrecognized/)
})
