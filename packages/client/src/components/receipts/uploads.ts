import { ApiError, apiFetch } from '../../lib/api';

export const MAX_PAGES = 10;
export const MAX_FILE_BYTES = 15 * 1024 * 1024;
export const ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,.heic,.heif';
export interface UploadResult { ids: number[]; issues: string[]; uncertain?: boolean }
interface Stored { receipts: { id: number }[]; refused: { name: string; reason: string }[] }

// One group is one receipt. Partition big groups below the 60 MiB request limit
// (including multipart headers); append later chunks to the first saved receipt.
export async function saveReceipts(groups: File[][], progress: (fileCount: number) => void): Promise<UploadResult> {
  const ids: number[] = [], issues: string[] = [];
  let count = 0;
  for (const group of groups) {
    let id: number | undefined;
    for (let i = 0; i < group.length;) {
      const batch: File[] = [];
      let bytes = 0;
      while (i < group.length && bytes + group[i].size <= 59 * 1024 * 1024) {
        bytes += group[i].size; batch.push(group[i++]);
      }
      if (!batch.length) { issues.push(`${group[i].name}: file too large.`); break; }
      const form = new FormData();
      if (group.length > 1 && !id) form.append('combine', 'true');
      batch.forEach(f => form.append('files', f));
      try {
        const { data } = await apiFetch<{ data: Stored }>(id ? `/receipts/${id}/files` : '/receipts', { method: 'POST', body: form });
        if (!id) { id = data.receipts[0].id; ids.push(id); }
        issues.push(...data.refused.map(r => `${r.name}: ${r.reason}`));
      } catch (e) {
        const message = e instanceof Error ? e.message : 'Upload failed.';
        issues.push(`${batch.map(f => f.name).join(', ')}: ${message}`);
        if (!(e instanceof ApiError) || ![409, 422].includes(e.status)) {
          issues.push('Upload stopped. Check Receipts before trying again.');
          return { ids, issues, uncertain: !(e instanceof ApiError) || e.status === 0 || e.status >= 500 };
        }
      }
      count += batch.length; progress(count);
    }
  }
  return { ids, issues };
}
