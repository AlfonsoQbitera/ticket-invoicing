import { getAuth } from 'firebase-admin/auth';
import './firebase.js';

export const VALID_ROLES = ['admin', 'sala'];

/**
 * Verifica el ID token de Firebase y exige un custom claim `role` válido ('admin' | 'sala').
 * Quien se registre sin rol asignado recibe 403.
 */
export async function requireAuth(req, res, next) {
  const token = (req.headers.authorization || '').match(/^Bearer (.+)$/)?.[1];
  if (!token) return res.status(401).json({ error: 'No autenticado' });
  try {
    const decoded = await getAuth().verifyIdToken(token);
    if (!VALID_ROLES.includes(decoded.role)) {
      return res.status(403).json({ error: 'Usuario sin permisos asignados' });
    }
    req.user = { uid: decoded.uid, email: decoded.email, role: decoded.role };
    next();
  } catch {
    res.status(401).json({ error: 'Sesión no válida' });
  }
}

export const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user?.role) ? next() : res.status(403).json({ error: 'Sin permisos' });