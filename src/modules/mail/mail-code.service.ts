import bwipjs from 'bwip-js';
import QRCode from 'qrcode';
import { unprocessable } from '../../utils/app-error';

const SCAN_ID_RE = /^[A-HJ-NP-Z2-9]{10}$/;
export const INLINE_CODE_CID = 'scan-code';

export function assertValidScanIdPayload(scanId: string): void {
  if (!SCAN_ID_RE.test(scanId)) {
    throw unprocessable('Invalid Scan ID format for code generation', 'INVALID_SCAN_ID');
  }
}

export function codeAttachmentFilename(orderId: string): string {
  const safe = orderId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return `${safe || 'attendee'}-code.png`;
}

/**
 * Generates a PNG buffer encoding ONLY the immutable attendee `scanId`.
 * Never encodes PII, email addresses, or Order IDs.
 */
export async function generateCodePngBuffer(scanId: string, format: 'QR' | 'BARCODE'): Promise<Buffer> {
  assertValidScanIdPayload(scanId);
  if (format === 'QR') {
    return QRCode.toBuffer(scanId, {
      type: 'png',
      errorCorrectionLevel: 'M',
      width: 320,
      margin: 4,
      color: { dark: '#000000', light: '#FFFFFF' },
    });
  }

  return bwipjs.toBuffer({
    bcid: 'code128',
    text: scanId,
    scale: 3,
    height: 12,
    includetext: true,
    textxalign: 'center',
    backgroundcolor: 'FFFFFF',
    paddingwidth: 10,
    paddingheight: 10,
  });
}

export async function generateCodeDataUri(scanId: string, format: 'QR' | 'BARCODE'): Promise<string> {
  const buffer = await generateCodePngBuffer(scanId, format);
  return `data:image/png;base64,${buffer.toString('base64')}`;
}
