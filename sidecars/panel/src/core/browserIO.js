/**
 * @fileoverview Browser clipboard and Blob-download capabilities with owned temporary resources.
 */

/**
 * 在浏览器端通过内存 Blob 触发文件下载（统一承载文本与二进制载荷）。
 *
 * @param {string} filename
 * @param {BlobPart} blobPart
 * @param {string} [mimeType]
 * @returns {boolean}
 */
export function triggerBlobDownload(
  filename,
  blobPart,
  mimeType = 'application/octet-stream'
) {
  if (
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof document === 'undefined' ||
    !document.body
  ) {
    return false;
  }

  let anchor = null;
  let url = null;
  let downloaded = false;
  const errors = [];
  try {
    const blob = new Blob([blobPart], { type: mimeType });
    url = URL.createObjectURL(blob);
    anchor = document.createElement('a');
    anchor.setAttribute('href', url);
    anchor.setAttribute('download', String(filename || 'export.dat'));
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    downloaded = true;
  } catch (error) {
    errors.push(error);
  } finally {
    try {
      if (anchor?.parentNode) anchor.parentNode.removeChild(anchor);
    } catch (error) {
      errors.push(error);
    }
    if (url) {
      if (downloaded && errors.length === 0) {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else {
        try {
          URL.revokeObjectURL(url);
        } catch (error) {
          errors.push(error);
        }
      }
    }
  }
  for (const error of errors) console.error('Blob download failed', error);
  return downloaded && errors.length === 0;
}

/**
 * 在浏览器端通过内存 Blob 触发文本文件下载。
 *
 * @param {string} filename
 * @param {string} content
 * @param {string} [mimeType]
 * @returns {boolean}
 */
export function triggerTextFileDownload(
  filename,
  content,
  mimeType = 'application/json;charset=utf-8'
) {
  return triggerBlobDownload(
    String(filename || 'export.json'),
    String(content ?? ''),
    mimeType
  );
}

/**
 * 轻量剪贴板复制工具（优先 Clipboard API，能力缺失或权限限制时使用隐藏 textarea）。
 *
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyPlainTextToClipboard(text) {
  const str = String(text ?? '');
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch (error) {
      if (error?.name !== 'NotAllowedError' && error?.name !== 'SecurityError') throw error;
    }
  }
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') return false;

  let textarea = null;
  let failure = null;
  try {
    textarea = document.createElement('textarea');
    textarea.value = str;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    return Boolean(document.execCommand('copy'));
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      if (textarea?.parentNode) textarea.parentNode.removeChild(textarea);
    } catch (cleanupError) {
      if (failure) console.error('Clipboard cleanup failed', cleanupError);
      else throw cleanupError;
    }
  }
}

/**
 * 复制 PNG 图片 Blob 到系统剪贴板（需要支持 Async Clipboard Image API 的宿主）。
 * 宿主不支持或权限被拒时静默返回 `false`，由调用方回退至文本/SVG 复制提示。
 *
 * @param {Blob} blob
 * @param {string} [mimeType='image/png']
 * @returns {Promise<boolean>}
 */
export async function copyImageBlobToClipboard(blob, mimeType = 'image/png') {
  if (
    !blob ||
    typeof navigator === 'undefined' ||
    typeof navigator.clipboard?.write !== 'function' ||
    typeof ClipboardItem !== 'function'
  ) {
    return false;
  }
  try {
    const item = new ClipboardItem({ [mimeType]: blob });
    await navigator.clipboard.write([item]);
    return true;
  } catch (error) {
    if (
      error?.name === 'NotAllowedError' ||
      error?.name === 'SecurityError' ||
      error?.name === 'TypeError' ||
      error?.name === 'DataError'
    ) {
      return false;
    }
    console.error('Clipboard image write failed', error);
    return false;
  }
}
