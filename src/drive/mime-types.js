export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

// Items that must never be deleted by this tool: trashing a folder in a
// Shared Drive trashes everything beneath it.
export const NEVER_DELETE_MIMES = new Set([FOLDER_MIME, SHORTCUT_MIME]);

// Google-native files with real content that can be compared by name + size.
// Anything else under application/vnd.google-apps.* (folders, shortcuts,
// maps, sites, ...) has no meaningful size and must not be grouped.
export const COMPARABLE_NATIVE_MIMES = [
  'application/vnd.google-apps.document',
  'application/vnd.google-apps.spreadsheet',
  'application/vnd.google-apps.presentation',
  'application/vnd.google-apps.form',
  'application/vnd.google-apps.drawing',
];

export function isNeverDelete(mimeType) {
  return NEVER_DELETE_MIMES.has(mimeType);
}
