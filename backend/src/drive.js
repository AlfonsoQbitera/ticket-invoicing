import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { google } from 'googleapis';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

let driveClient = null;
let cachedKey = '';

function getConfig() {
  return {
    folderId: process.env.DRIVE_FOLDER_ID?.trim() || '',
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() || '',
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() || '',
    refreshToken: process.env.GOOGLE_OAUTH_REFRESH_TOKEN?.trim() || '',
    useServiceAccount: process.env.DRIVE_AUTH_MODE?.trim() === 'service_account',
    localDir: process.env.LOCAL_INVOICES_DIR?.trim() || '',
  };
}

/**
 * Devuelve qué destino de carpeta está activo según las variables de entorno:
 * - 'drive' si hay DRIVE_FOLDER_ID configurado
 * - 'local' si hay LOCAL_INVOICES_DIR configurado (útil en desarrollo con emuladores)
 * - 'disabled' si no se ha configurado ninguno todavía
 */
export function getFolderStorageMode() {
  const cfg = getConfig();
  const hasDriveAuth = Boolean(
    (cfg.clientId && cfg.clientSecret && cfg.refreshToken) || cfg.useServiceAccount
  );
  if (cfg.folderId && hasDriveAuth) return 'drive';
  if (cfg.localDir) return 'local';
  if (cfg.folderId) return 'drive'; // mostrará el aviso de que faltan credenciales OAuth si tampoco hay localDir
  return 'disabled';
}

function getDrive(cfg) {
  if (!cfg.folderId) {
    const err = new Error('Falta configurar DRIVE_FOLDER_ID en el backend');
    err.status = 500;
    throw err;
  }

  const key = `${cfg.useServiceAccount}|${cfg.clientId}|${cfg.refreshToken}`;
  if (driveClient && cachedKey === key) return driveClient;

  if (cfg.clientId && cfg.clientSecret && cfg.refreshToken) {
    // Modo recomendado para cuentas de Google gratuitas (no Workspace): usa la cuota del usuario
    const oauth2Client = new google.auth.OAuth2(cfg.clientId, cfg.clientSecret);
    oauth2Client.setCredentials({ refresh_token: cfg.refreshToken });
    driveClient = google.drive({ version: 'v3', auth: oauth2Client });
  } else if (cfg.useServiceAccount) {
    // Solo para Unidades Compartidas (Shared Drives) de Google Workspace
    const auth = new google.auth.GoogleAuth({ scopes: [DRIVE_SCOPE] });
    driveClient = google.drive({ version: 'v3', auth });
  } else {
    const err = new Error(
      'Faltan credenciales OAuth de Google Drive (GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET y GOOGLE_OAUTH_REFRESH_TOKEN)'
    );
    err.status = 500;
    throw err;
  }

  cachedKey = key;
  return driveClient;
}

function escapeQueryValue(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function saveBufferToLocalFolder({ localDir, filename, buffer }) {
  const resolvedDir = path.resolve(localDir);
  await fs.mkdir(resolvedDir, { recursive: true });
  const safeName = path.basename(filename);
  const fullPath = path.join(resolvedDir, safeName);
  await fs.writeFile(fullPath, Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));
  return {
    mode: 'local',
    id: safeName,
    name: safeName,
    webViewLink: null,
    localPath: fullPath,
  };
}

/**
 * Guarda o actualiza un archivo en la carpeta configurada (Google Drive o carpeta local).
 * Si se pasa `existingFileId` y el archivo sigue existiendo en Drive, lo actualiza directamente.
 */
export async function uploadBufferToDrive({ filename, mimeType, buffer, existingFileId = null }) {
  const cfg = getConfig();
  const mode = getFolderStorageMode();

  if (mode === 'disabled') {
    return { mode: 'disabled', skipped: true };
  }

  if (mode === 'local') {
    return saveBufferToLocalFolder({ localDir: cfg.localDir, filename, buffer });
  }

  const drive = getDrive(cfg);
  const toMedia = () => ({
    mimeType,
    body: Readable.from(Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)),
  });

  // 1. Si ya conocemos el fileId en Drive de cuando se creó la factura, intentamos actualizarlo por ID
  if (existingFileId) {
    try {
      const updatedById = await drive.files.update({
        fileId: existingFileId,
        requestBody: { name: filename },
        media: toMedia(),
        fields: 'id, name, webViewLink',
        supportsAllDrives: true,
      });
      return { mode: 'drive', ...updatedById.data };
    } catch (err) {
      // Si el archivo fue borrado manualmente en Drive (404), seguimos abajo para recrearlo
      if (err?.code !== 404 && err?.status !== 404) throw err;
    }
  }

  // 2. Buscar por nombre dentro de la carpeta para evitar duplicados
  const q = `name = '${escapeQueryValue(filename)}' and '${escapeQueryValue(cfg.folderId)}' in parents and trashed = false`;
  const existing = await drive.files.list({
    q,
    fields: 'files(id, name)',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });

  const match = existing.data.files?.[0];
  if (match?.id) {
    const updated = await drive.files.update({
      fileId: match.id,
      media: toMedia(),
      fields: 'id, name, webViewLink',
      supportsAllDrives: true,
    });
    return { mode: 'drive', ...updated.data };
  }

  // 3. Crear archivo nuevo en la carpeta
  const created = await drive.files.create({
    requestBody: {
      name: filename,
      parents: [cfg.folderId],
    },
    media: toMedia(),
    fields: 'id, name, webViewLink',
    supportsAllDrives: true,
  });

  return { mode: 'drive', ...created.data };
}