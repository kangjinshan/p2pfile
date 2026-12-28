import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Direct } from '../ui/direct.mjs'

function pair(local, remote) {
  return new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
    ['selected', { localCandidateId: 'a', remoteCandidateId: 'b' }],
    ['a', { candidateType: local }],
    ['b', { candidateType: remote }]
  ])
}

test('only direct, verified ICE paths unlock the file picker', async t => {
  const previous = globalThis.RTCPeerConnection
  t.after(() => { globalThis.RTCPeerConnection = previous })
  globalThis.RTCPeerConnection = class {
    close() {}
  }
  for (const [local, remote, allowed] of [
    ['host', 'host', true],
    ['srflx', 'prflx', true],
    ['host', 'relay', false],
    ['relay', 'host', false],
    ['unknown', 'host', false]
  ]) {
    const events = []
    const direct = new Direct({
      host: true,
      stun: [],
      connected: () => events.push('open'),
      failure: () => events.push('blocked'),
      signal: () => events.push('signal')
    })
    try {
      direct.pc.getStats = () => pair(local, remote)
      const channel = { send: value => events.push(value), close() {} }
      direct.bind(channel)
      direct.pc.onicecandidate({ candidate: { type: 'relay' } })
      await assert.rejects(direct.receive({ candidate: { candidate: 'candidate:1 1 udp 1 192.0.2.1 9999 typ relay' } }))
      await assert.rejects(direct.receive({ description: { type: 'answer', sdp: 'a=candidate:1 1 udp 1 192.0.2.1 9999 typ relay' } }))
      await channel.onopen()
      assert.deepEqual(events, allowed ? ['open', 'ready'] : ['blocked'])
    } finally {
      direct.close()
    }
  }
})
