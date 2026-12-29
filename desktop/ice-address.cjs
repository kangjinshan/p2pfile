'use strict'

const os = require('node:os')
const { BlockList, SocketAddress, isIPv4, isIPv6 } = require('node:net')

const lan = new BlockList()
lan.addSubnet('10.0.0.0', 8)
lan.addSubnet('172.16.0.0', 12)
lan.addSubnet('192.168.0.0', 16)

const globalUnicast = new BlockList()
globalUnicast.addSubnet('2000::', 3, 'ipv6')
const special = new BlockList()
// IETF protocol assignments (including Teredo), documentation, 6to4 and 6bone.
for (const [base, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3ffe::', 16], ['3fff::', 20]]) {
  special.addSubnet(base, bits, 'ipv6')
}

function usableAddress(address) {
  if (isIPv4(address)) return lan.check(address) ? address : null
  if (typeof address !== 'string' || address.includes('%') || !isIPv6(address) ||
      !globalUnicast.check(address, 'ipv6') || special.check(address, 'ipv6')) return null
  return new SocketAddress({ address, family: 'ipv6' }).address
}

function ownAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(entry => !entry.internal)
    .map(entry => usableAddress(entry.address)).filter(Boolean)
}

function hasIPv6() {
  // Adapter enumeration can fail transiently while switching networks.
  try { return ownAddresses().some(isIPv6) } catch { return false }
}

async function lookup(hostname, session, options, timeout) {
  let timer
  try {
    const result = await Promise.race([
      session.resolveHost(hostname, options),
      new Promise(resolve => { timer = setTimeout(resolve, timeout) })
    ])
    return result?.endpoints
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function hostAddress(hostname, session) {
  if (typeof hostname !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.local$/i.test(hostname)) return null
  try {
    // A new ICE name may not yet be published. Retry active address
    // families without the cache if the initial query stalls.
    let endpoints = await lookup(hostname, session, { source: 'mdns' }, 180)
    if (!endpoints?.length) {
      await new Promise(resolve => setTimeout(resolve, 60))
      const types = new Set(ownAddresses().map(address => isIPv4(address) ? 'A' : 'AAAA'))
      const results = await Promise.all([...types].map(queryType => lookup(hostname, session, {
        source: 'mdns', queryType, cacheUsage: 'disallowed'
      }, 1200)))
      endpoints = results.filter(Boolean).flat()
    }
    if (!endpoints?.length) return null
    // Keep invalid results in the set so a mixed response is never accepted.
    const addresses = new Set(endpoints.map(endpoint => usableAddress(endpoint.address)))
    if (addresses.size !== 1) return null
    const [address] = addresses
    return address && ownAddresses().includes(address) ? address : null
  } catch {
    return null
  }
}

module.exports = { hasIPv6, hostAddress }
