// Pure-function checks for the gateway request-origin policy.
import assert from 'node:assert'
import os from 'node:os'
import {
  collectAllowedHosts,
  hostOf,
  isHostAllowed,
  isOriginAllowed,
  isFormContentType,
  isMutatingMethod,
  isProxyRequest,
} from '../../work/lib/security.js'

let failed = 0
const check = (label, fn) => {
  try {
    fn()
    console.log('PASS  ' + label)
  } catch (error) {
    failed += 1
    console.log('FAIL  ' + label + ' -> ' + (error?.message || error))
  }
}

const hosts = collectAllowedHosts(['pec.example.com'])

check('Host 127.0.0.1:7317 allowed', () => assert.ok(isHostAllowed('127.0.0.1:7317', hosts)))
check('Host [::1]:7317 allowed', () => assert.ok(isHostAllowed('[::1]:7317', hosts)))
check('Host localhost:7317 allowed', () => assert.ok(isHostAllowed('localhost:7317', hosts)))
check('Host LAN address allowed', () => {
  const lan = Object.values(os.networkInterfaces()).flat().find((entry) => entry && entry.family === 'IPv4' && !entry.internal)
  if (lan) assert.ok(isHostAllowed(lan.address + ':7317', hosts))
})
check('extra configured host allowed', () => assert.ok(isHostAllowed('pec.example.com', hosts)))
check('rebinding Host evil.example rejected', () => assert.ok(!isHostAllowed('evil.example', hosts)))
check('empty Host rejected', () => assert.ok(!isHostAllowed('', hosts)))

check('hostOf strips port', () => assert.equal(hostOf('10.0.0.2:7317'), '10.0.0.2'))
check('hostOf strips IPv6 brackets', () => assert.equal(hostOf('[::1]:7317'), '::1'))

const opts = { allowedOrigins: new Set(['https://tunnel.example']), allowNullOrigin: false }
check('no Origin allowed (curl)', () => assert.ok(isOriginAllowed('', '127.0.0.1:7317', opts)))
check('same-origin allowed (phone page)', () => assert.ok(isOriginAllowed('http://192.168.1.5:7317', '192.168.1.5:7317', opts)))
check('loopback origin allowed (desktop window)', () => assert.ok(isOriginAllowed('http://127.0.0.1:5610', '127.0.0.1:7317', opts)))
check('extra origin allowed (tunnel)', () => assert.ok(isOriginAllowed('https://tunnel.example', '127.0.0.1:7317', opts)))
check('evil origin rejected', () => assert.ok(!isOriginAllowed('https://evil.example', '127.0.0.1:7317', opts)))
check('null origin rejected by default', () => assert.ok(!isOriginAllowed('null', '127.0.0.1:7317', opts)))
check('null origin allowed when enabled', () => assert.ok(isOriginAllowed('null', '127.0.0.1:7317', { allowNullOrigin: true })))
check('https same host allowed', () => assert.ok(isOriginAllowed('https://pec.example.com', 'pec.example.com', opts)))

check('form content type detected', () => assert.ok(isFormContentType('application/x-www-form-urlencoded; charset=utf-8')))
check('multipart detected', () => assert.ok(isFormContentType('multipart/form-data; boundary=x')))
check('JSON is not a form', () => assert.ok(!isFormContentType('application/json')))
check('text/plain is not a form', () => assert.ok(!isFormContentType('text/plain')))
check('octet-stream is not a form', () => assert.ok(!isFormContentType('application/octet-stream')))

check('mutating methods', () => {
  assert.ok(isMutatingMethod('POST'))
  assert.ok(isMutatingMethod('delete'))
  assert.ok(!isMutatingMethod('GET'))
  assert.ok(!isMutatingMethod('OPTIONS'))
})

check('proxy headers detected', () => {
  assert.ok(isProxyRequest({ 'cf-connecting-ip': '1.2.3.4' }))
  assert.ok(isProxyRequest({ 'x-forwarded-for': '1.2.3.4' }))
  assert.ok(!isProxyRequest({ host: '127.0.0.1' }))
})

console.log(failed === 0 ? 'ALL CHECKS PASSED' : failed + ' FAILED')
process.exit(failed === 0 ? 0 : 1)