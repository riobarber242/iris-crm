// Sala del chat interno que el usuario está mirando AHORA (null si ninguna). La
// escribe InternalChatClient y la lee AdminShell para no hacer sonar el aviso de un
// mensaje que ya está en pantalla. Con la pestaña oculta no cuenta como "mirando".
let activeRoomId: string | null = null;

export function setActiveInternalRoom(roomId: string | null) {
  activeRoomId = roomId;
}

export function isViewingInternalRoom(roomId: string): boolean {
  return activeRoomId === roomId && document.visibilityState === 'visible';
}
