/**
 * @fileoverview 统一文本/二进制文件导出及剪贴板复制客户端 (`fileExportClient.js`)。
 * 优先调用本机后端 `/api/export-file` 落盘到用户 Downloads（或插件 `.data/exports`）并返回真实绝对路径，
 * 同时通过全局 Toast 清晰展示保存位置并提供「打开位置」快捷按钮；
 * 独立浏览器按已知能力选择文件 picker 或 Blob 下载；未知异常保留原始堆栈。
 */

import { t } from '../i18n/index.js';
import { showUiToast } from '../store/uiStore.js';
import { isWindowOverlayMode } from './httpClient.js';
import { requestLocalFileExport, requestExportReveal } from '../api/exportApi.js';
import { triggerBlobDownload, copyPlainTextToClipboard } from './browserIO.js';
import { uint8ArrayToBase64 } from './xlsxBuilder.js';

function isHostEmbeddedWebview() {
  if (typeof window === 'undefined') return false;
  return Boolean(window.sidecar?.fetch) || isWindowOverlayMode();
}

function getPickerTypesForFilename(filename, mimeType) {
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.xlsx') || String(mimeType || '').includes('spreadsheetml')) {
    return [
      {
        description: 'Excel Workbook',
        accept: {
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
        },
      },
    ];
  }
  if (lower.endsWith('.png') || String(mimeType || '').includes('image/png')) {
    return [{ description: 'PNG Image', accept: { 'image/png': ['.png'] } }];
  }
  if (lower.endsWith('.svg') || String(mimeType || '').includes('svg')) {
    return [{ description: 'SVG Image', accept: { 'image/svg+xml': ['.svg'] } }];
  }
  if (lower.endsWith('.csv') || String(mimeType || '').includes('csv')) {
    return [{ description: 'CSV', accept: { 'text/csv': ['.csv'] } }];
  }
  if (lower.endsWith('.md') || String(mimeType || '').includes('markdown')) {
    return [{ description: 'Markdown', accept: { 'text/markdown': ['.md'] } }];
  }
  return [{ description: 'JSON', accept: { 'application/json': ['.json'] } }];
}

/**
 * 调用本机后端在系统文件管理器中打开并高亮选中已导出的文件。
 * 兼容热更新后常驻父进程 `main.mjs` 尚未注册新路由的场景，自动回退至 `POST /api/settings` 穿透转发至最新 Worker。
 *
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
export async function revealExportedFile(filePath) {
  if (!filePath || !isHostEmbeddedWebview()) return false;
  try {
    const result = await requestExportReveal(filePath);
    return Boolean(result?.ok);
  } catch (error) {
    if (error.httpStatus === 403 && error.data?.fallbackBrowser === true) return false;
    console.error('Reveal exported file failed', error);
    showUiToast({ message: t('export.failed'), detail: error.message, tone: 'warn', durationMs: 5200 });
    return false;
  }
}

/**
 * 共享多阶段导出与 Toast 反馈骨架（本机落盘 -> 宿主拦截保护 -> File System Access Picker -> Blob 下载）。
 */
async function runExportPipelineWithFeedback({
  safeName,
  mimeType,
  backendPayload,
  writablePayload,
}) {
  if (isHostEmbeddedWebview()) {
    let localRes;
    try {
      localRes = await requestLocalFileExport(backendPayload);
    } catch (error) {
      if (!(error.httpStatus === 403 && error.data?.fallbackBrowser === true)) {
        console.error('Local file export failed', error);
        showUiToast({ message: t('export.failed'), detail: error.message, tone: 'warn', durationMs: 5200 });
        return { ok: false, mode: 'failed' };
      }
    }
    if (localRes && localRes.ok && localRes.filePath) {
      const savedPath = String(localRes.filePath);
      const savedName = String(localRes.fileName || safeName);
      showUiToast({
        message: t('export.savedLocal', { file: savedName }),
        detail: savedPath,
        actionLabel: t('export.openFolder'),
        onAction: () => {
          void revealExportedFile(savedPath);
        },
        tone: 'ok',
        durationMs: 7000,
      });
      return { ok: true, mode: 'local', filePath: savedPath, fileName: savedName };
    }

    // 在 Antigravity Sidecar / 双栖 Electron 宿主内，<a download> 会被静默吞掉，绝不误报“已下载到浏览器”
    showUiToast({
      message: t('export.failed'),
      detail: t('export.hostUnavailable'),
      tone: 'warn',
      durationMs: 5200,
    });
    return { ok: false, mode: 'failed' };
  }

  if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: safeName,
        types: getPickerTypesForFilename(safeName, mimeType),
      });
      const writable = await handle.createWritable();
      await writable.write(writablePayload);
      await writable.close();
      const pickedName = handle.name || safeName;
      showUiToast({
        message: t('export.savedPicked', { file: pickedName }),
        tone: 'ok',
        durationMs: 4200,
      });
      return { ok: true, mode: 'picker', fileName: pickedName };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return { ok: false, mode: 'cancelled' };
      }
      console.error('File picker export failed, falling back to browser download', err);
    }
  }

  const ok = triggerBlobDownload(safeName, writablePayload, mimeType);
  if (ok) {
    showUiToast({
      message: t('export.savedBrowser', { file: safeName }),
      detail: t('export.savedBrowserHint'),
      tone: 'info',
      durationMs: 5000,
    });
    return { ok: true, mode: 'browser', fileName: safeName };
  }

  showUiToast({
    message: t('export.failed'),
    tone: 'warn',
    durationMs: 3600,
  });
  return { ok: false, mode: 'failed' };
}

/**
 * 统一文本导出入口：优先本机后端落盘（返回精确路径 + 支持一键打开所在目录），
 * 仅在真正独立浏览器上下文下降级为浏览器保存。
 *
 * @param {string} filename
 * @param {string} content
 * @param {string} [mimeType='application/json;charset=utf-8']
 * @returns {Promise<{ ok: boolean, mode: 'local' | 'picker' | 'browser' | 'cancelled' | 'failed', filePath?: string, fileName?: string }>}
 */
export async function exportTextFileWithFeedback(
  filename,
  content,
  mimeType = 'application/json;charset=utf-8'
) {
  const safeName = String(filename || 'export.txt');
  const text = String(content ?? '');
  return runExportPipelineWithFeedback({
    safeName,
    mimeType,
    backendPayload: {
      filename: safeName,
      content: text,
      mimeType,
    },
    writablePayload: text,
  });
}

/**
 * 统一二进制文件导出入口（用于原生 `.xlsx` Excel 工作簿）。
 *
 * @param {string} filename
 * @param {Uint8Array} bytes
 * @param {string} [mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
 * @returns {Promise<{ ok: boolean, mode: 'local' | 'picker' | 'browser' | 'cancelled' | 'failed', filePath?: string, fileName?: string }>}
 */
export async function exportBinaryFileWithFeedback(
  filename,
  bytes,
  mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
) {
  const safeName = String(filename || 'export.xlsx');
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    showUiToast({ message: t('export.failed'), tone: 'warn', durationMs: 3600 });
    return { ok: false, mode: 'failed' };
  }
  return runExportPipelineWithFeedback({
    safeName,
    mimeType,
    backendPayload: {
      filename: safeName,
      content: uint8ArrayToBase64(bytes),
      encoding: 'base64',
      mimeType,
    },
    writablePayload: bytes,
  });
}

/**
 * 复制文本到剪贴板并弹出轻量提示条。
 *
 * @param {string} text
 * @param {string} successMessage
 * @returns {Promise<boolean>}
 */
export async function copyTextWithFeedback(text, successMessage) {
  let ok;
  try {
    ok = await copyPlainTextToClipboard(text);
  } catch (error) {
    console.error('Clipboard copy failed', error);
    ok = false;
  }
  if (ok) {
    showUiToast({
      message: successMessage || t('export.copied'),
      tone: 'ok',
      durationMs: 2400,
    });
  } else {
    showUiToast({
      message: t('export.copyFailed'),
      tone: 'warn',
      durationMs: 3200,
    });
  }
  return ok;
}
