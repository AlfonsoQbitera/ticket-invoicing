# Guía de ejecución en local (100 % offline con Emuladores)

Esta guía resume los pasos y configuraciones necesarias para lanzar el proyecto `ticket-invoicing` en local usando **3 consolas independientes**, sin necesidad de conectarse a un proyecto real en la nube ni consumir cuota de Cloud Vision (usando `MOCK_OCR`).

---

## 0. Requisitos previos y configuración inicial (solo la primera vez)

Antes de lanzar las consolas, asegúrate de cumplir con estos requisitos y archivos de configuración:

1. **Software necesario:**
   - **Node.js** (v20.6+ o v24 recomendado, para soporte nativo de `--env-file` y `--watch`).
   - **Java JDK 11 o superior** instalado en el sistema (requerido por los emuladores de Firestore y Storage). Puedes comprobarlo con `java -version`.
   - **Firebase CLI** instalado globalmente (`npm install -g firebase-tools`).

2. **Bloque de emuladores en `firebase.json` (raíz del proyecto):**
   Verifica que `firebase.json` incluya la configuración de puertos de los emuladores (Firestore usa `8085` para no chocar con el `8080` del backend):
   ```json
   "emulators": {
     "auth": { "port": 9099 },
     "firestore": { "port": 8085 },
     "storage": { "port": 9199 },
     "ui": { "enabled": true, "port": 4000 }
   }
   ```

3. **Variables de entorno del Backend (`backend/.env`):**
   ```env
   PORT=8080
   GCLOUD_PROJECT=demo-tickets
   GOOGLE_CLOUD_PROJECT=demo-tickets
   STORAGE_BUCKET=demo-tickets.appspot.com
   VAT_RATE=10
   INVOICE_SERIES=A
   FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099
   FIRESTORE_EMULATOR_HOST=127.0.0.1:8085
   FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199
   MOCK_OCR=true
   ```

4. **Variables de entorno del Frontend (`frontend/.env`):**
   ```env
   VITE_FIREBASE_API_KEY=demo-api-key
   VITE_FIREBASE_AUTH_DOMAIN=demo-tickets.firebaseapp.com
   VITE_FIREBASE_PROJECT_ID=demo-tickets
   VITE_FIREBASE_STORAGE_BUCKET=demo-tickets.appspot.com
   VITE_FIREBASE_MESSAGING_SENDER_ID=000000000000
   VITE_FIREBASE_APP_ID=1:000000000000:web:000000000000
   VITE_USE_EMULATORS=true
   ```
   *(Recuerda también que `frontend/vite.config.js` debe tener configurado el `server.proxy` redirigiendo `/api` a `http://localhost:8080`, y `frontend/src/firebase.js` debe conectar con `connectAuthEmulator(auth, 'http://127.0.0.1:9099')` cuando `VITE_USE_EMULATORS === 'true'`).*

---

## 1. Consola 1: Emuladores de Firebase

Simula **Authentication**, **Firestore** y **Storage** en local. El prefijo `demo-` permite trabajar sin haber iniciado sesión en Firebase CLI.

```cmd
cd F:\development\workspaces\ticket-invoicing
firebase emulators:start --project demo-tickets --only auth,firestore,storage
```

> **💡 Consejo (Persistencia de datos):** Por defecto, al cerrar esta consola se borran los usuarios, tickets y facturas de prueba. Si quieres que los datos se guarden automáticamente en una carpeta local entre sesiones, arráncalo así:
> ```cmd
> firebase emulators:start --project demo-tickets --only auth,firestore,storage --import=./.emulator-data --export-on-exit
> ```

- **Panel de control local (Emulator UI):** [http://127.0.0.1:4000](http://127.0.0.1:4000)

### Crear el usuario Admin inicial (si arrancas en limpio)
1. Abre [http://127.0.0.1:4000/auth](http://127.0.0.1:4000/auth) y haz clic en **Add user**.
2. Introduce un correo y contraseña de prueba (ej. `admin@local.test` / `123456`).
3. En la sección **Custom Claims (optional)**, añade exactamente:
   ```json
   {"role": "admin"}
   ```
4. Haz clic en **Save**.

---

## 2. Consola 2: Backend (API Express)

Arranca el servidor Node.js cargando `backend/.env` y con recarga automática al guardar cambios en el código:

```cmd
cd F:\development\workspaces\ticket-invoicing\backend
node --env-file=.env --watch src/index.js
```

- **Verificación de estado:** Abre [http://localhost:8080/api/health](http://localhost:8080/api/health) (debe responder `{"ok":true}`).
- *Nota:* Si modificas archivos `.js` se reiniciará solo, pero si editas `backend/.env`, detén el proceso con `Ctrl + C` y vuelve a ejecutar el comando.

---

## 3. Consola 3: Frontend (Vite)

Arranca el servidor de desarrollo web con recarga instantánea (HMR):

```cmd
cd F:\development\workspaces\ticket-invoicing\frontend
npm run dev
```

- **URL de la aplicación:** [http://localhost:5173](http://localhost:5173)
- Inicia sesión con el usuario creado en el paso 1 (`admin@local.test` / `123456`). Desde la pestaña **Usuarios** de la propia web podrás crear cuentas adicionales con perfil `Sala` o `Admin`.

---

## Resumen rápido de puertos locales

| Servicio | URL / Puerto |
| :--- | :--- |
| **Aplicación Web (Vite)** | `http://localhost:5173` |
| **Backend API (Express)** | `http://localhost:8080` |
| **Panel Emulator UI** | `http://127.0.0.1:4000` |
| **Emulador Auth** | `127.0.0.1:9099` |
| **Emulador Firestore** | `127.0.0.1:8085` |
| **Emulador Storage** | `127.0.0.1:9199` |