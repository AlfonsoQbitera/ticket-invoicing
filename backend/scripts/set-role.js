// Uso: node scripts/set-role.js usuario@correo.com [admin|sala]
// Requiere credenciales: gcloud auth application-default login
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const VALID_ROLES = ['admin', 'sala'];
const [email, role = 'sala'] = process.argv.slice(2);

if (!email || !VALID_ROLES.includes(role)) {
  console.error('Uso: node scripts/set-role.js <email> [admin|sala]');
  process.exit(1);
}

initializeApp({ projectId: process.env.GOOGLE_CLOUD_PROJECT });
const user = await getAuth().getUserByEmail(email);
await getAuth().setCustomUserClaims(user.uid, { role });
console.log(`${email} -> role=${role} (el usuario debe volver a iniciar sesión)`);