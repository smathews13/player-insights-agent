import { MAX_BRAND_IMAGE_BYTES } from '../../shared/branding';

export const BRAND_IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp';

/** What is wrong with a chosen image before it is sent, or '' when it may go. */
export function brandImageProblem(file: Pick<File, 'size' | 'type'>): string {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) return 'Use a PNG, JPEG or WebP image.';
  if (file.size > MAX_BRAND_IMAGE_BYTES) {
    return `Choose an image no larger than ${Math.round(MAX_BRAND_IMAGE_BYTES / 1024)} KB.`;
  }
  return '';
}
