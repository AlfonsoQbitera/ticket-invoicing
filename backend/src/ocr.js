import { createHash } from 'node:crypto';
import vision from '@google-cloud/vision';

let client;

function buildMockTicketText(imageBuffer) {
  // Genera un número determinista de 5 dígitos según los bytes de la imagen
  const num = (createHash('sha256').update(imageBuffer).digest().readUInt32BE(0) % 90000) + 10000;

  return `Restaurante PAELLERIA GAUDI
B05461298
C/ Provenza, 269
08008 Barcelona
09 dic. 2026 16:48
Identificador: ${num}
Sala-Mesa: 1 - 30
Número de comensales: 3
----------------------------------------
AGUA 50CL
2.0 x 2,40 € 4,80 €
57. PAELLA GAMBAS POLLO 24,00 €
57. PAELLA GAMBAS POLLO 24,00 €
17. CHAMPIÑONES AL AJILLO 7,80 €
10. PAN CON TOMATE 3,95 €
41. DON QUIJOTE 12,50 €
85. COPA 50CL 5,40 €
. CORTADO 1,80 €
cafe con leche 2,00 €
----------------------------------------
10 Artículos
TOTAL 86,25 €`;
}

/** Devuelve el texto completo reconocido en la imagen (Buffer). */
export async function extractText(imageBuffer) {
  if (process.env.MOCK_OCR === 'true') {
    return buildMockTicketText(imageBuffer);
  }

  client ??= new vision.ImageAnnotatorClient();
  const [result] = await client.documentTextDetection({
    image: { content: imageBuffer },
    imageContext: { languageHints: ['es', 'ca'] },
  });
  return result.fullTextAnnotation?.text ?? '';
}