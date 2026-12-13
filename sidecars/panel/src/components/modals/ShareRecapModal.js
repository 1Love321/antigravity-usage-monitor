/**
 * @fileoverview Lightweight, zero-dependency preview and export modal (`ShareRecapModal.js`)
 * for Period Recap Cards (`period_recap`) and Session Receipt Cards (`session_receipt`).
 *
 * Mounts inside the nearest `.app-shell` (preserving Shadow DOM styles in floating overlays)
 * or falls back to the caller's container element, sitting at `z-index: 55` below `AppToast` (`z-index: 60`).
 */

import { defineComponent } from '../../core/component.js';
import { h, isEventInside, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { detectHostColorScheme } from '../../core/appearance.js';
import { copyImageBlobToClipboard } from '../../core/browserIO.js';
import {
  copyTextWithFeedback,
  exportBinaryFileWithFeedback,
  exportTextFileWithFeedback,
  revealExportedFile,
} from '../../core/fileExportClient.js';
import { sanitizeExportFilename } from '../../reports/exportCommon.js';
import { getEffectiveLocale, i18nStore, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { showUiToast } from '../../store/uiStore.js';
import { Button } from '../ui/Button.js';
import { CustomScrollbar } from '../ui/CustomScrollbar.js';
import { ToggleSwitch } from '../ui/ToggleSwitch.js';
import {
  buildPeriodRecapCardSvg,
  buildSessionReceiptCardSvg,
  renderSvgToPngBytes,
  resolveComputedPanelAccent,
  resolveComputedPanelTheme,
  svgToDataUri,
} from '../../features/export/shareRecapCard.js';

export const ShareRecapModal = defineComponent({
  name: 'ShareRecapModal',
  setup({ props, onCleanup }) {
    const getHomeContainer =
      typeof props?.getHomeContainer === 'function' ? props.getHomeContainer : null;

    let openState = false;
    let currentSpec = null; // { mode: 'period_recap' | 'session_receipt', input, accentKey?, nowMs? }
    let redactPrivate = true;
    let cardTheme = 'dark';
    let isBusy = false;
    let currentCard = null;

    const titleIconSlot = h('span', { className: 'share-recap-title-icon', 'aria-hidden': 'true' }, [
      createSvgIcon('share-card', { size: 14 }),
    ]);
    const titleTextEl = h('span', { className: 'share-recap-title-text', text: t('shareCard.modalRecapTitle') });
    const closeBtn = Button({
      variant: 'icon',
      className: 'share-recap-close-btn',
      ariaLabel: t('shareCard.close'),
      title: t('shareCard.close'),
      content: [createSvgIcon('close', { size: 13 })],
      onClick: () => close(),
    });

    const headerEl = h('div', { className: 'panel-header share-recap-header' }, [
      h('span', { className: 'panel-title share-recap-title' }, [titleIconSlot, titleTextEl]),
      closeBtn.el,
    ]);

    const privacyLabelEl = h('span', {
      className: 'share-recap-control-label',
      text: t('shareCard.hidePrivate'),
    });
    const privacyToggle = ToggleSwitch({
      preset: 'enable',
      modelValue: 'on',
      ariaLabel: t('shareCard.hidePrivate'),
      onUpdateModelValue: (val) => {
        redactPrivate = val !== 'off';
        rerenderCard();
      },
    });

    function getThemeToggleOptions() {
      return [
        { value: 'dark', label: t('shareCard.themeDark') },
        { value: 'light', label: t('shareCard.themeLight') },
      ];
    }

    const themeToggle = ToggleSwitch({
      options: getThemeToggleOptions(),
      modelValue: cardTheme,
      ariaLabel: t('shareCard.themeAria'),
      onUpdateModelValue: (val) => {
        cardTheme = val === 'light' ? 'light' : 'dark';
        rerenderCard();
      },
    });

    const controlsBarEl = h('div', { className: 'share-recap-controls' }, [
      h('div', { className: 'share-recap-control-group' }, [
        privacyLabelEl,
        privacyToggle.el,
      ]),
      h('div', { className: 'share-recap-control-group share-recap-theme-group' }, [
        themeToggle.el,
      ]),
    ]);

    const previewImg = h('img', {
      className: 'share-recap-preview-img',
      alt: t('shareCard.previewAlt'),
      decoding: 'async',
    });
    const previewFallbackSlot = h('div', {
      className: 'share-recap-preview-fallback',
      hidden: true,
    });

    previewImg.addEventListener?.('error', () => {
      if (!currentCard?.svg || typeof DOMParser !== 'function' || typeof document === 'undefined') {
        return;
      }
      try {
        const parsed = new DOMParser().parseFromString(currentCard.svg, 'image/svg+xml');
        const svgRoot = parsed?.documentElement;
        if (svgRoot && String(svgRoot.nodeName || '').toLowerCase() === 'svg') {
          previewFallbackSlot.textContent = '';
          const imported =
            typeof document.importNode === 'function'
              ? document.importNode(svgRoot, true)
              : svgRoot.cloneNode?.(true);
          if (imported) {
            previewFallbackSlot.appendChild(imported);
            patchAttr(previewImg, 'hidden', true);
            patchAttr(previewFallbackSlot, 'hidden', false);
          }
        }
      } catch {
        // Keep image node intact if DOMParser fallback fails
      }
    });

    const previewContentEl = h('div', { className: 'share-recap-preview-inner' }, [
      previewImg,
      previewFallbackSlot,
    ]);
    const previewScroll = CustomScrollbar({
      contentEl: previewContentEl,
      className: 'share-recap-preview-scroll',
    });

    const savePngLabelEl = h('span', { text: t('shareCard.savePng') });
    const savePngBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary share-recap-save-btn',
        onClick: () => {
          void handleSavePng();
        },
      },
      [createSvgIcon('download', { size: 13 }), savePngLabelEl]
    );

    const copyBtnLabelEl = h('span', { text: t('shareCard.copyImage') });
    const copyBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary share-recap-copy-btn',
        onClick: () => {
          void handleCopyImage();
        },
      },
      [createSvgIcon('copy', { size: 13 }), copyBtnLabelEl]
    );

    const saveSvgLabelEl = h('span', { text: t('shareCard.saveSvg') });
    const saveSvgBtn = Button({
      variant: 'ghost',
      className: 'share-recap-svg-btn',
      title: t('shareCard.saveSvgTip'),
      ariaLabel: t('shareCard.saveSvgTip'),
      content: [createSvgIcon('file-text', { size: 12 }), saveSvgLabelEl],
      onClick: () => {
        void handleSaveSvg();
      },
    });

    const actionsBarEl = h('div', { className: 'share-recap-actions' }, [
      saveSvgBtn.el,
      h('div', { className: 'share-recap-actions-primary' }, [copyBtn, savePngBtn]),
    ]);

    const dialogEl = h('section', { className: 'panel share-recap-dialog' }, [
      headerEl,
      controlsBarEl,
      previewScroll.el,
      actionsBarEl,
    ]);

    const backdropEl = h(
      'div',
      {
        className: 'share-recap-backdrop',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t('shareCard.modalRecapTitle'),
        hidden: true,
        onClick: (e) => {
          if (!openState) return;
          if (isEventInside(e, dialogEl)) return;
          e?.stopPropagation?.();
          close();
        },
      },
      [dialogEl]
    );

    function syncBusyState() {
      patchAttr(savePngBtn, 'disabled', isBusy);
      patchAttr(copyBtn, 'disabled', isBusy);
      saveSvgBtn.setProps({ disabled: isBusy });
      patchText(savePngLabelEl, isBusy ? t('shareCard.rendering') : t('shareCard.savePng'));
    }

    function syncHeaderForMode() {
      const isReceipt = currentSpec?.mode === 'session_receipt';
      const heading = isReceipt ? t('shareCard.modalReceiptTitle') : t('shareCard.modalRecapTitle');
      patchText(titleTextEl, heading);
      patchAttr(backdropEl, 'aria-label', heading);
      titleIconSlot.textContent = '';
      titleIconSlot.appendChild(createSvgIcon('share-card', { size: 14 }));
      patchClasses(dialogEl, {
        'is-receipt': isReceipt,
        'is-recap': !isReceipt,
      });
    }

    function rerenderCard() {
      if (!currentSpec) return;
      const mountHost = backdropEl.parentNode || getHomeContainer?.() || null;
      const hostScheme = detectHostColorScheme(mountHost);
      const accentColor = resolveComputedPanelAccent(mountHost);
      const liveTheme = cardTheme === hostScheme ? resolveComputedPanelTheme(mountHost) : null;
      const opts = {
        redactPrivate,
        theme: cardTheme,
        accentKey: currentSpec.accentKey || 'host',
        accentColor,
        liveTheme,
        locale: getEffectiveLocale(),
        ...(currentSpec.nowMs != null ? { nowMs: currentSpec.nowMs } : {}),
      };
      currentCard =
        currentSpec.mode === 'session_receipt'
          ? buildSessionReceiptCardSvg(currentSpec.input, opts)
          : buildPeriodRecapCardSvg(currentSpec.input, opts);

      patchAttr(backdropEl, 'data-card-mode', currentSpec.mode || 'period_recap');
      patchAttr(backdropEl, 'data-redact-private', redactPrivate ? 'true' : 'false');
      patchAttr(backdropEl, 'data-card-theme', cardTheme);
      patchAttr(previewFallbackSlot, 'hidden', true);
      patchAttr(previewImg, 'hidden', false);
      patchAttr(previewImg, 'src', svgToDataUri(currentCard.svg));
      patchAttr(previewImg, 'width', String(currentCard.width));
      patchAttr(previewImg, 'height', String(currentCard.height));
      previewScroll.refresh();
    }

    function mountIntoBestHost() {
      const home = getHomeContainer?.() || null;
      const appShell = home?.closest?.('.app-shell') || null;
      const targetHost = appShell || home;
      if (targetHost && backdropEl.parentNode !== targetHost) {
        targetHost.appendChild(backdropEl);
      }
    }

    function restoreHomeHost() {
      const home = getHomeContainer?.() || null;
      if (home && backdropEl.parentNode !== home) {
        home.appendChild(backdropEl);
      }
    }

    function open(spec) {
      if (!spec || typeof spec !== 'object') return;
      currentSpec = {
        mode: spec.mode === 'session_receipt' ? 'session_receipt' : 'period_recap',
        input: spec.input || {},
        accentKey: spec.accentKey || 'host',
        ...(spec.nowMs != null ? { nowMs: spec.nowMs } : {}),
      };
      // Always default to privacy-redacted ON when opening so private names never leak accidentally
      redactPrivate = spec.redactPrivate !== undefined ? Boolean(spec.redactPrivate) : true;
      const hostEl = getHomeContainer?.() || backdropEl.parentNode || null;
      cardTheme =
        spec.theme === 'light' || spec.theme === 'dark'
          ? spec.theme
          : detectHostColorScheme(hostEl);

      privacyToggle.setValue(redactPrivate ? 'on' : 'off');
      themeToggle.setProps({
        options: getThemeToggleOptions(),
        modelValue: cardTheme,
      });

      mountIntoBestHost();
      syncHeaderForMode();
      rerenderCard();
      openState = true;
      patchAttr(backdropEl, 'hidden', false);
      previewScroll.refresh({ sync: true });
    }

    function close() {
      if (!openState) return;
      openState = false;
      patchAttr(backdropEl, 'hidden', true);
      restoreHomeHost();
    }

    async function handleSavePng() {
      if (isBusy || !currentCard) return;
      isBusy = true;
      syncBusyState();
      try {
        const rendered = await renderSvgToPngBytes(currentCard.svg, {
          width: currentCard.width,
          height: currentCard.height,
          scale: 2,
        });
        if (rendered.ok && rendered.bytes) {
          const filename = sanitizeExportFilename(currentCard.fileBaseName, 'png');
          await exportBinaryFileWithFeedback(filename, rendered.bytes, 'image/png');
          return;
        }
        // Graceful SVG fallback when Canvas/Image rendering is unavailable in restricted hosts
        const svgName = sanitizeExportFilename(currentCard.fileBaseName, 'svg');
        const res = await exportTextFileWithFeedback(
          svgName,
          currentCard.svg,
          'image/svg+xml;charset=utf-8'
        );
        if (res.ok) {
          showUiToast({
            message: t('shareCard.savedSvgFallback'),
            detail: res.filePath || res.fileName || svgName,
            ...(res.mode === 'local' && res.filePath
              ? {
                  actionLabel: t('export.openFolder'),
                  onAction: () => {
                    void revealExportedFile(res.filePath);
                  },
                }
              : {}),
            tone: 'info',
            durationMs: 5200,
          });
        }
      } finally {
        isBusy = false;
        syncBusyState();
      }
    }

    async function handleSaveSvg() {
      if (isBusy || !currentCard) return;
      const svgName = sanitizeExportFilename(currentCard.fileBaseName, 'svg');
      await exportTextFileWithFeedback(svgName, currentCard.svg, 'image/svg+xml;charset=utf-8');
    }

    async function handleCopyImage() {
      if (isBusy || !currentCard) return;
      isBusy = true;
      syncBusyState();
      try {
        const rendered = await renderSvgToPngBytes(currentCard.svg, {
          width: currentCard.width,
          height: currentCard.height,
          scale: 2,
        });
        if (rendered.ok && rendered.blob) {
          const copiedImg = await copyImageBlobToClipboard(rendered.blob, 'image/png');
          if (copiedImg) {
            showUiToast({
              message: t('shareCard.copiedImage'),
              tone: 'ok',
              durationMs: 2600,
            });
            return;
          }
        }
        // Graceful fallback to copying clean SVG markup
        await copyTextWithFeedback(currentCard.svg, t('shareCard.copiedSvgFallback'));
      } finally {
        isBusy = false;
        syncBusyState();
      }
    }

    function refreshLocale() {
      patchText(privacyLabelEl, t('shareCard.hidePrivate'));
      privacyToggle.setProps({ ariaLabel: t('shareCard.hidePrivate') });
      themeToggle.setProps({
        ariaLabel: t('shareCard.themeAria'),
        options: getThemeToggleOptions(),
        modelValue: cardTheme,
      });
      closeBtn.setProps({
        ariaLabel: t('shareCard.close'),
        title: t('shareCard.close'),
      });
      patchAttr(previewImg, 'alt', t('shareCard.previewAlt'));
      patchText(savePngLabelEl, isBusy ? t('shareCard.rendering') : t('shareCard.savePng'));
      patchText(copyBtnLabelEl, t('shareCard.copyImage'));
      patchText(saveSvgLabelEl, t('shareCard.saveSvg'));
      saveSvgBtn.setProps({
        title: t('shareCard.saveSvgTip'),
        ariaLabel: t('shareCard.saveSvgTip'),
      });
      syncHeaderForMode();
      if (openState && currentSpec) {
        rerenderCard();
      }
    }

    function onDocKeyDown(e) {
      if (!openState) return;
      if (e?.key === 'Escape') {
        e.preventDefault?.();
        e.stopPropagation?.();
        close();
      }
    }

    if (typeof document !== 'undefined') {
      document.addEventListener?.('keydown', onDocKeyDown, true);
    }

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => refreshLocale(),
      { immediate: false }
    );

    onCleanup(() => {
      openState = false;
      unsubI18n();
      if (typeof document !== 'undefined') {
        document.removeEventListener?.('keydown', onDocKeyDown, true);
      }
      if (backdropEl.parentNode?.removeChild) {
        backdropEl.parentNode.removeChild(backdropEl);
      }
      privacyToggle.destroy();
      themeToggle.destroy();
      closeBtn.destroy();
      saveSvgBtn.destroy();
      previewScroll.destroy();
    });

    return {
      el: backdropEl,
      refs: {
        dialogEl,
        previewImg,
        privacyToggle,
        themeToggle,
        closeBtn,
        savePngBtn,
        copyBtn,
        saveSvgBtn,
        open,
        close,
        isOpen: () => openState,
        setRedactPrivate: (next) => {
          redactPrivate = Boolean(next);
          privacyToggle.setValue(redactPrivate ? 'on' : 'off');
          rerenderCard();
        },
        setCardTheme: (next) => {
          cardTheme = next === 'light' ? 'light' : 'dark';
          themeToggle.setValue(cardTheme);
          rerenderCard();
        },
        getState: () => ({
          open: openState,
          mode: currentSpec?.mode || null,
          redactPrivate,
          cardTheme,
          isBusy,
        }),
        getCurrentCard: () => currentCard,
        refreshLocale,
      },
    };
  },
});
