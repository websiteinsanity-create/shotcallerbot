// Discord voice opcode 5 contains the current speaking bits. The priority
// bit is available only on the underlying voice websocket.
function watchSpeakingFlags(connection, label, onFlags, onReset) {
  let networking;
  let socket;
  let socketListener;
  let stopped = false;

  function handlePacket(packet) {
    if (packet?.op !== 5 || typeof packet.d?.user_id !== 'string') return;
    if (connection.state?.status && connection.state.status !== 'ready') return;
    const flags = Number(packet.d.speaking);
    if (!Number.isInteger(flags)) return;
    try { onFlags?.(packet.d.user_id, flags); }
    catch (error) { console.warn(`[flags] ${label}: could not handle speaking flags:`, error.message); }
  }

  function attachSocket(next) {
    if (socket === next) return;
    if (socket) {
      socket.removeListener('packet', socketListener);
      onReset?.();
    }
    socket = next;
    socketListener = next ? packet => {
      if (!stopped && socket === next) handlePacket(packet);
    } : undefined;
    if (socketListener) socket.on('packet', socketListener);
  }

  function handleNetworkingState(_old, next) {
    attachSocket(next?.ws);
  }

  function handleConnectionState(_old, next) {
    if (next?.status === 'destroyed') {
      stop();
      return;
    }
    if (next?.status && next.status !== 'ready') onReset?.();
    if (networking === next?.networking) return;
    networking?.removeListener('stateChange', handleNetworkingState);
    networking = next?.networking;
    attachSocket(networking?.state?.ws);
    networking?.on('stateChange', handleNetworkingState);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    connection.removeListener('stateChange', handleConnectionState);
    networking?.removeListener('stateChange', handleNetworkingState);
    networking = undefined;
    attachSocket(undefined);
  }

  handleConnectionState(null, connection.state);
  if (!stopped) connection.on('stateChange', handleConnectionState);
  return stop;
}

module.exports = { watchSpeakingFlags };
