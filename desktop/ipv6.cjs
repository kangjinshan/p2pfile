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

async function publicIPv6(hostname, session) {
  if (typeof hostname !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.local$/i.test(hostname)) return null
  try {
    // Never guess which interface an ICE socket is bound to, even if this
    // machine has only one public address. The candidate must identify it.
    const { endpoints } = await session.resolveHost(hostname, { source: 'mdns' })
    if (endpoints.length !== 1) return null
    const address = globalAddress(endpoints[0].address)
    return address && ownAddresses().includes(address) ? address : null
  } catch {
    return null
  }
}

module.exports = { hasIPv6, publicIPv6 }
