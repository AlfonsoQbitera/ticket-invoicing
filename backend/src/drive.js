import { Readable } from 'node:stream';
import { google } from 'googleapis';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const folderId = process.env.DRIVE_FOLDER_ID?.trim() || '';

let driveClient = null;

function getDrive() {
  if (!folderId) {
    const err = new Error('Falta configurar DRIVE_FOLDER_ID en el backend');
    err.status = 500;
    throw err;
  }
  if (!driveClient) {
    const auth = new google.auth.GoogleAuth({ scopes: [DRIVE_SCOPE] });
    driveClient = google.drive({ version: 'v3', auth });
  }
  return driveClient;
}

function escapeQueryValue(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function uploadBufferToDrive({ filename, mimeType, buffer }) {
  const drive = getDrive();
  const q = `name = '${escapeQueryValue(filename)}' and '${escapeQueryValue(folderId)}' in parents and trashed = false`;

  const existing = await drive.files.list({
    q,
    fields: 'files(id, name)',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });

  const media = {
    mimeType,
    body: Readable.from(Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)),
  };

  const match = existing.data.files?.[0];
  if (match?.id) {
    const updated = await drive.files.update({
      fileId: match.id,
      media,
      fields: 'id, name, webViewLink',
      supportsAllDrives: true,
    });
    return updated.data;
  }

  const created = await drive.files.create({
    requestBody: {
      name: filename,
      parents: [folderId],
    },
    media,
    fields: 'id, name, webViewLink',
    supportsAllDrives: true,
  });

  return created.data;
}