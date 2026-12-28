'use strict'

const os = require('node:os')
const { BlockList, SocketAddress, isIPv6 } = require('node:net')

const globalUnicast = new BlockList()
globalUnicast.addSubnet('2000::', 3, 'ipv6')
const special = new BlockList()
// IETF protocol assignments (including Teredo), documentation, 6to4 and 6bone.
for (const [base, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3ffe::', 16], ['3fff::', 20]]) {
  special.addSubnet(base, bits, 'ipv6')
}

function globalAddress(address) {
  if (typeof address !== 'string' || address.includes('%') || !isIPv6(address) ||
      !globalUnicast.check(address, 'ipv6') || special.check(address, 'ipv6')) return null
  return new SocketAddress({ address, family: 'ipv6' }).address
}

function ownAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(entry => !entry.internal && entry.family === 'IPv6')
    .map(entry => globalAddress(entry.address)).filter(Boolean)
}

function hasIPv6() {
  // Adapter enumeration can fail transiently while switching networks.
  try { return ownAddresses().length > 0 } catch { return false }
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

async function publicIPv6(hostname, session) {
  if (typeof hostname !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.local$/i.test(hostname)) return null
  try {
    // A new ICE name may not yet be published. Start a fresh AAAA query
    // within the IPv6 head start, even if Chromium's default query stalls.
    let endpoints = await lookup(hostname, session, { source: 'mdns' }, 180)
    if (!endpoints?.length) {
      await new Promise(resolve => setTimeout(resolve, 60))
      endpoints = await lookup(hostname, session, {
        source: 'mdns', queryType: 'AAAA', cacheUsage: 'disallowed'
      }, 1200)
    }
    if (!endpoints?.length) return null
    // Keep invalid results in the set so a mixed response is never accepted.
    const addresses = new Set(endpoints.map(endpoint => globalAddress(endpoint.address)))
    if (addresses.size !== 1) return null
    const [address] = addresses
    return address && ownAddresses().includes(address) ? address : null
  } catch {
    return null
  }
}

module.exports = { hasIPv6, publicIPv6 }
