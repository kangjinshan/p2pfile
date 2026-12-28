// Keep signaling limited to room controls and WebRTC data channel negotiation.
const only = (obj, ...keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(key => keys.includes(key));

function validName(value) {
  return typeof value === 'string' && value.length <= 64 && value.trim()
    && !/[\p{Cc}\p{Bidi_Control}]/u.test(value);
}

function iceLine(value) {
  if (typeof value !== 'string' || value.length > 1024 || /[^\x20-\x7e]/.test(value)) return false;
  // The fixed typ position excludes relay candidates, including those embedded in SDP.
  return /^candidate:[\w+\/-]+ +\d+ +(?:udp|tcp) +\d+ +[\w.:%-]+ +\d+ +typ +(?:host|srflx|prflx)(?: +[\w-]+ +[\w.:+\/%-]+)* *$/i.test(value)
    && !/\btyp +relay\b/i.test(value);
}

function validIce(ice) {
  return only(ice, 'candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment')
    && (ice.candidate === '' || iceLine(ice.candidate))
    && (ice.sdpMid == null || (typeof ice.sdpMid === 'string' && /^[\w.-]{1,64}$/.test(ice.sdpMid)))
    && (ice.sdpMLineIndex == null || ice.sdpMLineIndex === 0)
    && (ice.usernameFragment == null || (typeof ice.usernameFragment === 'string'
      && /^[\w+\/-]{1,256}$/.test(ice.usernameFragment)));
}

function validDescription(description) {
  if (!only(description, 'type', 'sdp') || !['offer', 'answer'].includes(description.type)) return false;
  const { sdp } = description;
  if (typeof sdp !== 'string' || sdp.length > 12 * 1024 || !sdp.startsWith('v=0')) return false;
  let channels = 0;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.length > 1024 || /[^\x20-\x7e]/.test(line)) return false;
    if (line.startsWith('m=')) {
      if (!/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel *$/.test(line)) return false;
      channels++;
    } else if (line.startsWith('a=candidate:')) {
      if (!iceLine(line.slice(2))) return false;
    } else if (line && !/^(?:[vostcb]=|a=(?:group|msid-semantic|ice-ufrag|ice-pwd|ice-options|fingerprint|setup|mid|sctp-port|max-message-size):|a=(?:extmap-allow-mixed|end-of-candidates|ice-lite|sendrecv)$)/.test(line)) {
      return false;
    }
  }
  return channels === 1;
}

export function validMessage(msg) {
  switch (msg?.type) {
    case 'create':
      return only(msg, 'type', 'name') && validName(msg.name);
    case 'join':
      return only(msg, 'type', 'name', 'code') && validName(msg.name)
        && typeof msg.code === 'string' && /^\d{8}$/.test(msg.code);
    case 'approve':
    case 'reject':
    case 'ready':
      return only(msg, 'type', 'requestId') && typeof msg.requestId === 'string' && msg.requestId.length === 36;
    case 'signal':
      return typeof msg.requestId === 'string' && msg.requestId.length === 36 && (
        (only(msg, 'type', 'requestId', 'description') && validDescription(msg.description))
        || (only(msg, 'type', 'requestId', 'candidate') && validIce(msg.candidate))
      );
    default:
      return false;
  }
}
