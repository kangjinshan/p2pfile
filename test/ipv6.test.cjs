'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const { hasIPv6, publicIPv6 } = require('../desktop/ipv6.cjs')

const name = '01234567-89ab-cdef-0123-456789abcdef.local'
const ipv6 = '2401:1234::1'
const network = (address, internal = false) => ({ family: 'IPv6', address, internal })
const mdns = (...addresses) => ({
  async resolveHost(host, options) {
    assert.equal(host, name)
    assert.deepEqual(options, { source: 'mdns' })
    return { endpoints: addresses.map(address => ({ address })) }
  }
})

test('only return an unambiguous, current, public IPv6 address from the candidate itself', async t => {
  const eth = [network('2401:1234:0:0:0:0:0:1'), network('2401:1234::2')]
  t.mock.method(os, 'networkInterfaces', () => ({ eth }))
  assert.equal(hasIPv6(), true)
  assert.equal(await publicIPv6(name, mdns(ipv6)), ipv6)
  assert.equal(await publicIPv6(name, mdns('2401:1234::3')), null)
  assert.equal(await publicIPv6(name, mdns(ipv6, '2401:1234::2')), null)
  assert.equal(await publicIPv6(name, mdns(ipv6, '192.168.1.2')), null)
  assert.equal(await publicIPv6(name, mdns('192.168.1.2')), null)
  assert.equal(await publicIPv6(name, mdns()), null)
  assert.equal(await publicIPv6(name, { resolveHost: async () => { throw new Error() } }), null)
  const removing = { resolveHost: async () => { eth.shift(); return { endpoints: [{ address: ipv6 }] } } }
  assert.equal(await publicIPv6(name, removing), null)
})

test('ignore non-global or internal addresses, and never perform arbitrary host lookups', async t => {
  const ignored = ['::', '::1', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:192.168.1.1',
    '2001:db8::2', '2001::1', '2002::1', '3fff::2', '2401:1234::1%eth0', '192.168.1.1']
  const eth = [...ignored.map(address => network(address)), network(ipv6, true)]
  t.mock.method(os, 'networkInterfaces', () => ({ eth }))
  assert.equal(hasIPv6(), false)
  for (const address of [...ignored, ipv6]) assert.equal(await publicIPv6(name, mdns(address)), null)
  const resolveHost = t.mock.fn()
  for (const host of ['example.com', 'printer.local', ipv6, null, [name]]) {
    assert.equal(await publicIPv6(host, { resolveHost }), null)
  }
  assert.equal(resolveHost.mock.callCount(), 0)
})
