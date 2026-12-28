// Treat a room number as one token. In particular, the 2 in "P2PFile"
// and digits from a chat timestamp must never become part of the code.
function pastedCode(text) {
  const groups = text.normalize('NFKC').match(/\d+(?:[\s-]+\d+)*/g) ?? []
  let code
  for (const group of groups) {
    const digits = group.replace(/\D/g, '')
    if (digits.length < 8) continue
    if (code || !/^\d{4}\s*-?\s*\d{4}$/.test(group)) return null
    code = digits
  }
  return code
}

export function bindRoomCode(input, onChange, onError) {
  function display(digits, caret = digits.length, skipSpace = false) {
    const formatted = digits.replace(/^(\d{4})(\d)/, '$1 $2')
    if (input.value !== formatted) {
      input.value = formatted
      const offset = caret + Number(caret > 4 || (caret === 4 && skipSpace))
      input.setSelectionRange(offset, offset)
    }
    onChange()
  }

  function replace(text) {
    const code = pastedCode(text)
    // A rejected paste must not leave the previous room ready to submit.
    display(code || '')
    if (!code) onError('请只粘贴一个完整的 8 位房间号')
  }

  input.addEventListener('paste', event => {
    event.preventDefault()
    replace(event.clipboardData.getData('text/plain'))
  })

  function edit(event) {
    if (event.isComposing) return
    const value = input.value.normalize('NFKC')
    const digits = value.replace(/\D/g, '')
    if (digits.length >= 8 && /[^\d\s-]/.test(value)) return replace(value)
    const caret = value.slice(0, input.selectionStart).replace(/\D/g, '').length
    // Forward delete over the separator must advance to the next digit.
    display(digits, caret, event.inputType === 'deleteContentForward')
    if (digits.length > 8) onError('房间号应为 8 位，请核对数字')
  }
  input.addEventListener('input', edit)
  input.addEventListener('compositionend', edit)
}
