import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindRoomCode } from '../ui/room-code.mjs'

function field() {
  const input = new EventTarget()
  const errors = []
  input.value = ''
  input.setSelectionRange = start => { input.selectionStart = Math.min(start, input.value.length) }
  bindRoomCode(input, () => { input.canJoin = /^\d{4} \d{4}$/.test(input.value) }, message => errors.push(message))
  function paste(text) {
    const event = new Event('paste', { cancelable: true })
    event.clipboardData = { getData: type => type === 'text/plain' ? text : '' }
    input.dispatchEvent(event)
    assert.equal(event.defaultPrevented, true)
  }
  function edit(value, position = value.length, inputType = 'insertText') {
    input.value = value
    input.setSelectionRange(position)
    input.dispatchEvent(Object.assign(new Event('input'), { inputType }))
  }
  return { input, errors, paste, edit }
}

test('pasting a complete invitation replaces the old room regardless of the caret', () => {
  const { input, paste, edit, errors } = field()
  for (const text of [
    '12345678', ' 1234 5678 ', '1234-5678', '１２３４　５６７８', '１２３４－５６７８',
    'P2PFile 房间号 1234 5678', '17:23 来自 P2PFile 1.1.0 的邀请，房间号为 12345678。'
  ]) {
    edit('8765 4321')
    paste(text)
    assert.equal(input.value, '1234 5678')
    assert.equal(input.canJoin, true)
  }
  assert.deepEqual(errors, [])
})

test('an invalid paste clears the old room and never truncates to eight digits', () => {
  const { input, paste, errors } = field()
  for (const text of [
    '', '1234', 'P2PFile 1234567', '123456789', '1234 5678 9', '1234567812345678',
    '12345678，87654321', '1234 5678\n8765 4321', '1234abc5678', '12345-678'
  ]) {
    paste('87654321')
    paste(text)
    assert.equal(input.value, '')
    assert.equal(input.canJoin, false)
    assert.match(errors.pop(), /8 位房间号/)
  }
})

test('partial typing, edits in the middle and deleting across the separator keep the caret local', () => {
  const { input, edit, errors } = field()
  edit('１２３４５')
  assert.equal(input.value, '1234 5')
  assert.equal(input.selectionStart, 6)
  assert.equal(input.canJoin, false)
  edit('134 5678', 1, 'deleteContentBackward')
  assert.equal(input.value, '1345 678')
  assert.equal(input.selectionStart, 1)
  edit('12345 678', 2)
  assert.equal(input.value, '1234 5678')
  assert.equal(input.selectionStart, 2)
  assert.equal(input.canJoin, true)
  edit('12345678', 4, 'deleteContentBackward')
  assert.equal(input.selectionStart, 4)
  edit('12345678', 4, 'deleteContentForward')
  assert.equal(input.selectionStart, 5)
  assert.deepEqual(errors, [])
  edit('1234 56789')
  assert.equal(input.canJoin, false)
  assert.match(errors.pop(), /8 位/)
  edit('1234 5678', 9, 'deleteContentBackward')
  assert.equal(input.canJoin, true)
})
