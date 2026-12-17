# Tickets → facturas (Firebase + Cloud Run + Vision)

```
frontend/   PWA (Vite, JS vanilla) → Firebase Hosting
backend/    API Express en Cloud Run: Vision OCR, parser, Firestore, Storage, PDF
firebase.json   Hosting con rewrite /api/** → Cloud Run (servicio "ticket-api")
```

Flujo: foto → `POST /api/tickets/scan` (Vision → parser → validación → Firestore/Storage) →
revisión en pantalla → `POST /api/invoices` (numeración transaccional + PDF).

## 1. Proyecto y APIs

```bash
gcloud config set project TU-PROYECTO-ID
gcloud services enable run.googleapis.com cloudbuild.googleapis.com vision.googleapis.com \
  firestore.googleapis.com artifactregistry.googleapis.com
```
En la consola de Firebase: crear Firestore (modo nativo, `eur3`), Storage y activar
Authentication > Email/contraseña. Edita `.firebaserc` con tu ID de proyecto.

## 2. Backend (Cloud Run)

```bash
cd backend
gcloud run deploy ticket-api --source . --region europe-west1 --allow-unauthenticated \
  --set-env-vars STORAGE_BUCKET=TU-PROYECTO-ID.firebasestorage.app,VAT_RATE=10,INVOICE_SERIES=A
```
- `--allow-unauthenticated` es necesario para que Hosting pueda llamar al servicio;
  la seguridad real es el ID token de Firebase + el claim `role` (ver `src/auth.js`).
- La cuenta de servicio de Cloud Run necesita: `roles/datastore.user` y
  `roles/storage.objectAdmin` (sobre el bucket). Vision no requiere rol, solo la API activa.
- El nombre del servicio y la región deben coincidir con `firebase.json`.

## 3. Usuarios y roles

Crea los usuarios en la consola de Firebase Auth y asígnales rol:
```bash
cd backend && npm install
GOOGLE_CLOUD_PROJECT=TU-PROYECTO-ID node scripts/set-role.js persona@correo.com admin
```
Sin claim `role` la API devuelve 403, aunque alguien consiga registrarse.

## 4. Frontend (Hosting)

```bash
cd frontend && cp .env.example .env   # rellenar con la config web de Firebase
npm install && npm run build
cd .. && firebase deploy --only hosting,firestore,storage
```

## Desarrollo local

```bash
cd backend && npm install && gcloud auth application-default login
STORAGE_BUCKET=TU-PROYECTO-ID.firebasestorage.app GOOGLE_CLOUD_PROJECT=TU-PROYECTO-ID npm run dev
cd frontend && npm run dev          # proxy /api → localhost:8080
cd backend && npm test              # tests del parser
```

## Pendiente / a decidir

- **Parser**: los tests usan el texto *esperado* de Vision para el ticket de ejemplo.
  Con fotos reales, guarda `rawText` (ya se almacena en Firestore) y ajusta `src/parser.js`.
- **PDF**: `src/invoice.js` es un diseño provisional.
- **Emisor**: ahora sale del ticket (nombre comercial + CIF); falta la razón social real.
- **IVA**: `VAT_RATE=10` por defecto; confirmar con el gestor.
- **Verifactu / registros antifraude**: no implementado (afecta a numeración y almacenamiento).
- Iconos de la PWA, service worker (modo offline), permisos por rol, directorio de clientes.
