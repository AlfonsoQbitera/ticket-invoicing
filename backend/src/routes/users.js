import { Router } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { requireRole, VALID_ROLES } from '../auth.js';

const router = Router();
const httpError = (status, message) => Object.assign(new Error(message), { status });

// Todas las rutas de gestión de usuarios exigen perfil 'admin'
router.use(requireRole('admin'));

const serializeUser = (u) => ({
  uid: u.uid,
  email: u.email ?? '',
  role: u.customClaims?.role ?? null,
  disabled: Boolean(u.disabled),
  createdAt: u.metadata?.creationTime ? new Date(u.metadata.creationTime).toISOString() : null,
  lastSignInAt: u.metadata?.lastSignInTime ? new Date(u.metadata.lastSignInTime).toISOString() : null,
});

const mapAuthError = (err) => {
  switch (err?.code) {
    case 'auth/email-already-exists':
      return httpError(409, 'Ya existe un usuario con ese correo electrónico');
    case 'auth/invalid-email':
      return httpError(400, 'El formato del correo electrónico no es válido');
    case 'auth/invalid-password':
      return httpError(400, 'La contraseña debe tener al menos 6 caracteres');
    case 'auth/user-not-found':
      return httpError(404, 'Usuario no encontrado');
    default:
      return err;
  }
};

// Listar todos los usuarios
router.get('/', async (_req, res, next) => {
  try {
    const result = await getAuth().listUsers(1000);
    const list = result.users
      .map(serializeUser)
      .sort((a, b) => (a.email || '').localeCompare(b.email || '', 'es'));
    res.json(list);
  } catch (e) {
    next(mapAuthError(e));
  }
});

// Crear nuevo usuario con rol asignado
router.post('/', async (req, res, next) => {
  try {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '');
    const role = req.body?.role ?? 'sala';

    if (!email) throw httpError(400, 'El correo electrónico es obligatorio');
    if (password.length < 6) throw httpError(400, 'La contraseña debe tener al menos 6 caracteres');
    if (!VALID_ROLES.includes(role)) throw httpError(400, 'Rol no válido (usa admin o sala)');

    const created = await getAuth().createUser({ email, password });
    await getAuth().setCustomUserClaims(created.uid, { role });
    const fresh = await getAuth().getUser(created.uid);
    res.status(201).json(serializeUser(fresh));
  } catch (e) {
    next(mapAuthError(e));
  }
});

// Modificar rol, contraseña o estado activo/desactivado
router.patch('/:uid', async (req, res, next) => {
  try {
    const { uid } = req.params;
    const { role, password, disabled } = req.body ?? {};
    const isSelf = uid === req.user.uid;

    if (role !== undefined) {
      if (!VALID_ROLES.includes(role)) throw httpError(400, 'Rol no válido (usa admin o sala)');
      if (isSelf && role !== 'admin') {
        throw httpError(400, 'No puedes quitarte el rol de administrador a ti mismo');
      }
    }

    if (disabled !== undefined && isSelf && Boolean(disabled)) {
      throw httpError(400, 'No puedes desactivar tu propia cuenta');
    }

    const authUpdates = {};
    if (password !== undefined && password !== '') {
      if (String(password).length < 6) {
        throw httpError(400, 'La contraseña debe tener al menos 6 caracteres');
      }
      authUpdates.password = String(password);
    }
    if (disabled !== undefined) {
      authUpdates.disabled = Boolean(disabled);
    }

    if (Object.keys(authUpdates).length) {
      await getAuth().updateUser(uid, authUpdates);
    }

    if (role !== undefined) {
      const current = await getAuth().getUser(uid);
      await getAuth().setCustomUserClaims(uid, { ...(current.customClaims ?? {}), role });
      await getAuth().revokeRefreshTokens(uid);
    }

    const updated = await getAuth().getUser(uid);
    res.json(serializeUser(updated));
  } catch (e) {
    next(mapAuthError(e));
  }
});

// Eliminar usuario
router.delete('/:uid', async (req, res, next) => {
  try {
    const { uid } = req.params;
    if (uid === req.user.uid) {
      throw httpError(400, 'No puedes eliminar tu propia cuenta');
    }
    await getAuth().deleteUser(uid);
    res.status(204).end();
  } catch (e) {
    next(mapAuthError(e));
  }
});

export default router;