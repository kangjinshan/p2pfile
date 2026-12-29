'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const { hasIPv6, hostAddress } = require('../desktop/ice-address.cjs')

const name = '01234567-89ab-cdef-0123-456789abcdef.local'
const ipv6 = '2401:1234::1'
const network = (address, internal = false) => ({ family: address.includes(':') ? 'IPv6' : 'IPv4', address, internal })
const answer = (...addresses) => ({ endpoints: addresses.map(address => ({ address })) })
const mdns = (...addresses) => ({ resolveHost: async () => answer(...addresses) })

test('only return the exact current non-internal RFC1918 address bound to the ICE name', async t => {
  const accepted = ['10.8.1.2', '172.16.1.2', '172.31.1.2', '192.168.1.2']
  const ignored = ['172.15.1.2', '172.32.1.2', '127.0.0.1', '169.254.1.2', '100.64.0.1', '192.0.2.1']
  const eth = [...accepted, ...ignored].map(address => network(address))
  eth.push(network('192.168.1.3', true))
  t.mock.method(os, 'networkInterfaces', () => ({ eth }))
  assert.equal(hasIPv6(), false)
  for (const address of accepted) assert.equal(await hostAddress(name, mdns(address)), address)
  for (const address of [...ignored, '192.168.1.3', '192.168.1.4']) {
    assert.equal(await hostAddress(name, mdns(address)), null)
  }
  assert.equal(await hostAddress(name, mdns(...accepted)), null)
  assert.equal(await hostAddress(name, mdns(accepted[0], ignored[0])), null)
  eth.shift()
  assert.equal(await hostAddress(name, mdns(accepted[0])), null)
})

test('retry mDNS for IPv4 on IPv4-only and dual-stack networks without combining different sockets', async t => {
  const address = '192.168.1.2'
  const eth = [network(address)]
  t.mock.method(os, 'networkInterfaces', () => ({ eth }))
  const resolveHost = t.mock.fn(async (_, { queryType }) => {
    if (!queryType) return answer()
    return queryType === 'A' ? answer(address) : answer(ipv6)
  })
  assert.equal(await hostAddress(name, { resolveHost }), address)
  assert.deepEqual(resolveHost.mock.calls.at(-1).arguments, [
    name, { source: 'mdns', queryType: 'A', cacheUsage: 'disallowed' }
  ])
  eth.push(network(ipv6))
  assert.equal(await hostAddress(name, { resolveHost }), null)
})

test('only return an unambiguous, current, public IPv6 address from the candidate itself', async t => {
  const eth = [network('2401:1234:0:0:0:0:0:1'), network('2401:1234::2')]
  t.mock.method(os, 'networkInterfaces', () => ({ eth }))
  assert.equal(hasIPv6(), true)
  assert.equal(await hostAddress(name, mdns(ipv6)), ipv6)
  assert.equal(await hostAddress(name, mdns(ipv6, eth[0].address)), ipv6)
  assert.equal(await hostAddress(name, mdns('2401:1234::3')), null)
  assert.equal(await hostAddress(name, mdns(ipv6, '2401:1234::2')), null)
  assert.equal(await hostAddress(name, mdns(ipv6, '192.168.1.2')), null)
  assert.equal(await hostAddress(name, mdns('192.168.1.2')), null)
  assert.equal(await hostAddress(name, mdns()), null)
  assert.equal(await hostAddress(name, { resolveHost: async () => { throw new Error() } }), null)
  const removing = { resolveHost: async () => { eth.shift(); return { endpoints: [{ address: ipv6 }] } } }
  assert.equal(await hostAddress(name, removing), null)
})

test('retry failed, empty or stalled mDNS queries with an uncached AAAA request', async t => {
  t.mock.method(os, 'networkInterfaces', () => ({ eth: [network(ipv6)] }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const first of [() => { throw new Error() }, () => answer(), () => new Promise(() => {})]) {
    const resolveHost = t.mock.fn(async () => answer(ipv6))
    resolveHost.mock.mockImplementationOnce(first)
    const pending = hostAddress(name, { resolveHost })
    t.mock.timers.tick(200)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(resolveHost.mock.callCount(), 1)
    t.mock.timers.tick(100)
    assert.equal(await pending, ipv6)
    assert.deepEqual(resolveHost.mock.calls.map(call => call.arguments), [
      [name, { source: 'mdns' }],
      [name, { source: 'mdns', queryType: 'AAAA', cacheUsage: 'disallowed' }]
    ])
  }
})

test('bound both lookups and do not retry a conflicting or foreign answer', async t => {
  t.mock.method(os, 'networkInterfaces', () => ({ eth: [network(ipv6)] }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const resolveHost = t.mock.fn(() => new Promise(() => {}))
  const pending = hostAddress(name, { resolveHost })
  for (const ms of [200, 100, 1500]) {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(await pending, null)
  assert.equal(resolveHost.mock.callCount(), 2)
  for (const response of [answer(ipv6, '192.168.1.2'), answer('2401:1234::3')]) {
    const lookup = t.mock.fn(async () => response)
    assert.equal(await hostAddress(name, { resolveHost: lookup }), null)
    assert.equal(lookup.mock.callCount(), 1)
  }
})

test('ignore non-global IPv6 and internal addresses, and never perform arbitrary host lookups', async t => {
  const ignored = ['::', '::1', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:192.168.1.1',
    '2001:db8::2', '2001::1', '2002::1', '3fff::2', '2401:1234::1%eth0', '::192.168.1.1']
  const eth = [...ignored.map(address => network(address)), network(ipv6, true)]
  t.mock.method(os, 'networkInterfaces', () => ({ eth }))
  assert.equal(hasIPv6(), false)
  for (const address of [...ignored, ipv6]) assert.equal(await hostAddress(name, mdns(address)), null)
  const resolveHost = t.mock.fn()
  for (const host of ['example.com', 'printer.local', ipv6, null, [name]]) {
    assert.equal(await hostAddress(host, { resolveHost }), null)
  }
  assert.equal(resolveHost.mock.callCount(), 0)
})
