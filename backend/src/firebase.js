import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

// En Cloud Run usa la cuenta de servicio del servicio (credenciales por defecto).
initializeApp({ storageBucket: process.env.STORAGE_BUCKET });

export const db = getFirestore();
export const bucket = getStorage().bucket();
