/** Client side of expense bills: shrink photos before upload, fetch bills for viewing. */
import api from '@/lib/api';
import {
  EXPENSE_BILL_MAX_BYTES,
  type ExpenseBill,
  type ExpenseBillMimeType,
} from '@shared/expense-bills';

const MAX_IMAGE_EDGE = 1600;
const JPEG_QUALITIES = [0.82, 0.7, 0.55];

export type BillPrepareError = 'unsupported' | 'too_large';

export class BillPrepareFailure extends Error {
  constructor(readonly reason: BillPrepareError) {
    super(reason);
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(blob);
  });
}

export function blobToDataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(blob);
  });
}

/** Re-encodes a photo as JPEG no larger than 1600 px on its longest edge, dropping metadata. */
async function shrinkImage(file: File): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new BillPrepareFailure('unsupported');
  }
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new BillPrepareFailure('unsupported');
  context.fillStyle = 'white';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  for (const quality of JPEG_QUALITIES) {
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', quality),
    );
    if (blob && blob.size <= EXPENSE_BILL_MAX_BYTES) return blob;
  }
  throw new BillPrepareFailure('too_large');
}

/** Turns a picked file into the upload body; PDFs travel unchanged. */
export async function prepareBillUpload(
  file: File,
): Promise<{ file_name: string; data_base64: string }> {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (isPdf) {
    if (file.size > EXPENSE_BILL_MAX_BYTES) throw new BillPrepareFailure('too_large');
    return { file_name: file.name, data_base64: await blobToBase64(file) };
  }
  if (!file.type.startsWith('image/')) throw new BillPrepareFailure('unsupported');
  const blob = await shrinkImage(file);
  const baseName = file.name.replace(/\.[^.]+$/, '') || 'bill';
  return { file_name: `${baseName}.jpg`, data_base64: await blobToBase64(blob) };
}

export function isImageBill(mimeType: ExpenseBillMimeType): boolean {
  return mimeType.startsWith('image/');
}

export async function fetchBillBlob(bill: ExpenseBill): Promise<Blob> {
  const { data } = await api.get(`/expenses/${bill.expense_id}/bills/${bill.id}/content`, {
    responseType: 'blob',
  });
  return data as Blob;
}

/** Saves a bill through the browser's download flow. */
export async function downloadBill(bill: ExpenseBill): Promise<void> {
  const url = URL.createObjectURL(await fetchBillBlob(bill));
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = bill.file_name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}
