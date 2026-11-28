// Isomorphic URI helpers shared by the daemon and the browser UI.
// AHP identifies every state tree by a channel URI; DIM adds one extension
// scheme, `dim-board:`, for the factory Kanban board of a project.

export const ROOT_URI = 'ahp-root://';
export const SESSION_SCHEME = 'ahp-session:';
export const CHAT_SCHEME = 'ahp-chat:';
export const BOARD_SCHEME = 'dim-board:';

export const sessionUri = (id) => `${SESSION_SCHEME}/${id}`;
export const chatUri = (id) => `${CHAT_SCHEME}/${id}`;
export const boardUri = (id) => `${BOARD_SCHEME}/${id}`;

/** Returns the scheme including the trailing colon, e.g. `ahp-chat:`. */
export function schemeOf(uri) {
  const i = uri.indexOf(':');
  return i < 0 ? '' : uri.slice(0, i + 1);
}

/** Returns the id part of `scheme:/id` or `scheme://id`. */
export function idOf(uri) {
  return uri.replace(/^[a-z][a-z0-9+.-]*:\/{1,2}/i, '');
}

export function newId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export function shortId(len = 8) {
  return newId().replace(/-/g, '').slice(0, len);
}
