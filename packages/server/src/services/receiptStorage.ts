import path from 'node:path';
import { dataDir } from '../db/index.js';
import * as files from './receiptFiles.js';
import type { PreparedFile, ReceiptKind } from './receiptFiles.js';

export {
  MAX_RECEIPT_FILE_BYTES, CONTENT_TYPE, ReceiptFileError, prepareFile, sniffKind, fingerprint,
  type PreparedFile, type ReceiptKind, type SniffedKind,
} from './receiptFiles.js';

/** The receipts folder beside the database. Never under /uploads, which is served without sign-in. */
export const receiptsDir = (): string => path.join(dataDir, 'receipts');

export const receiptFilePath = (sha256: string, kind: ReceiptKind, variant: 'original' | 'preview'): string =>
  files.receiptFilePath(receiptsDir(), sha256, kind, variant);
export const writeReceiptFile = (p: PreparedFile): void => files.writeReceiptFile(receiptsDir(), p);
export const removeReceiptFile = (sha256: string, kind: ReceiptKind): void => files.removeReceiptFile(receiptsDir(), sha256, kind);
export const stageRemoval = (list: { sha256: string; kind: ReceiptKind }[]): ReturnType<typeof files.stageRemoval> => files.stageRemoval(receiptsDir(), list);
export const openReceiptFile = (sha256: string, kind: ReceiptKind, variant: 'original' | 'preview', hasPreview: boolean): string | null =>
  files.openReceiptFile(receiptsDir(), sha256, kind, variant, hasPreview);
