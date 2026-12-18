/**
 * @fileoverview Sliding SegmentedControl switcher with variable-width GPU glider.
 * Measures active button geometry via ResizeObserver so both inline variable-width
 * segments (e.g. "今天 / 1天 / ... / 自定义", "按步查看 (1520) / 总汇总") and equal-width
 * grid bars ("常规 / 结构 / 其他") glide smoothly without stretching from 0px on tab reveal.
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../../core/domPatch.js';
import { i18nStore, t } from '../../i18n/index.js';

export function createSegmentGlider(rootEl, { gliderEl = null } = {}) {
  const resolvedGliderEl =
    gliderEl || h('div', { className: 'seg-glider', 'aria-hidden': 'true' });
  let activeBtnEl = null;
  let observedBtnEl = null;
  let hasMeasuredVisible = false;
  let readyRafId = 0;

  function cancelReadyRaf() {
    if (readyRafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(readyRafId);
    }
    readyRafId = 0;
  }

  function syncGeometry({ snap = false } = {}) {
    if (!activeBtnEl) {
      cancelReadyRaf();
      hasMeasuredVisible = false;
      patchClasses(rootEl, { 'has-glider': false });
      patchClasses(resolvedGliderEl, { 'is-ready': false });
      return;
    }

    const w = Number(activeBtnEl.offsetWidth || 0);
    const h = Number(activeBtnEl.offsetHeight || 0);
    if (!(w > 0 && h > 0)) {
      // Hidden parent tab or headless Mock DOM: keep .seg-btn.is-active fallback background
      // and snap cleanly on first real paint when tab becomes visible.
      cancelReadyRaf();
      hasMeasuredVisible = false;
      patchClasses(rootEl, { 'has-glider': false });
      patchClasses(resolvedGliderEl, { 'is-ready': false });
      return;
    }

    const x = Number(activeBtnEl.offsetLeft || 0);
    const y = Number(activeBtnEl.offsetTop || 0);
    patchStyleVar(resolvedGliderEl, '--glider-x', `${x}px`);
    patchStyleVar(resolvedGliderEl, '--glider-y', `${y}px`);
    patchStyleVar(resolvedGliderEl, '--glider-w', `${w}px`);
    patchStyleVar(resolvedGliderEl, '--glider-h', `${h}px`);
    patchClasses(rootEl, { 'has-glider': true });

    if (!hasMeasuredVisible || snap) {
      hasMeasuredVisible = true;
      patchClasses(resolvedGliderEl, { 'is-ready': false });
      void resolvedGliderEl.offsetWidth;
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        cancelReadyRaf();
        readyRafId = window.requestAnimationFrame(() => {
          readyRafId = 0;
          if (hasMeasuredVisible) {
            patchClasses(resolvedGliderEl, { 'is-ready': true });
          }
        });
      } else {
        patchClasses(resolvedGliderEl, { 'is-ready': true });
      }
    }
  }

  let resizeObs = null;
  if (typeof ResizeObserver === 'function') {
    resizeObs = new ResizeObserver(() => {
      syncGeometry();
    });
    resizeObs.observe(rootEl);
  }

  function updateObservedActiveButton(nextActiveBtn) {
    if (!resizeObs || observedBtnEl === nextActiveBtn) return;
    if (observedBtnEl) {
      resizeObs.unobserve(observedBtnEl);
    }
    observedBtnEl = nextActiveBtn || null;
    if (observedBtnEl) {
      resizeObs.observe(observedBtnEl);
    }
  }

  function setActiveButton(nextActiveBtn, { snap = false } = {}) {
    activeBtnEl = nextActiveBtn || null;
    updateObservedActiveButton(activeBtnEl);
    syncGeometry({ snap });
  }

  function destroy() {
    cancelReadyRaf();
    resizeObs?.disconnect?.();
    resizeObs = null;
    observedBtnEl = null;
    activeBtnEl = null;
  }

  return {
    el: resolvedGliderEl,
    setActiveButton,
    sync: syncGeometry,
    destroy,
  };
}

export const SegmentedControl = defineComponent({
  name: 'SegmentedControl',
  setup({ getProps, setProps, emit, onCleanup }) {
    const gliderEl = h('div', { className: 'seg-glider', 'aria-hidden': 'true' });
    const rootEl = h(
      'div',
      {
        className: 'segmented',
        role: 'group',
        'aria-label': getProps().ariaLabel || t('ui.seg.defaultAria'),
      },
      [gliderEl]
    );
    const glider = createSegmentGlider(rootEl, { gliderEl });
    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        patchAttr(rootEl, 'aria-label', getProps().ariaLabel || t('ui.seg.defaultAria'));
      },
      { immediate: false }
    );
    onCleanup(unsubI18n);

    const btnMap = new Map();
    let orderedBtns = [];

    function selectValue(nextVal, btnEl = null) {
      if (getProps().disabled) return;
      const { modelValue, deselectToValue, onClickActive } = getProps();
      const targetVal =
        modelValue === nextVal &&
        deselectToValue !== undefined &&
        nextVal !== deselectToValue
          ? deselectToValue
          : nextVal;
      if (modelValue !== targetVal) {
        setProps({ modelValue: targetVal });
        emit('update:modelValue', targetVal);
      } else if (typeof onClickActive === 'function') {
        onClickActive(nextVal, btnEl || btnMap.get(String(nextVal)) || rootEl);
      }
    }

    function syncSegments() {
      const { options = [], modelValue, ariaLabel } = getProps();
      patchAttr(rootEl, 'aria-label', ariaLabel || t('ui.seg.defaultAria'));

      const validKeys = new Set(options.map((opt) => String(opt.value)));
      for (const [key, btn] of btnMap.entries()) {
        if (!validKeys.has(key)) {
          if (btn.parentNode === rootEl) {
            rootEl.removeChild(btn);
          }
          btnMap.delete(key);
        }
      }

      orderedBtns = [];
      let nextActiveBtn = null;

      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        const key = String(opt.value);
        let btn = btnMap.get(key);
        if (!btn) {
          btn = h('button', {
            type: 'button',
            className: 'seg-btn',
            onClick: (e) => {
              e.stopPropagation();
              selectValue(opt.value, btn);
            },
            onKeydown: (e) => {
              if (getProps().disabled) return;
              if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault();
                const curOpts = getProps().options || [];
                if (!curOpts.length) return;
                const curIdx = Math.max(
                  0,
                  curOpts.findIndex((o) => String(o.value) === key)
                );
                const delta = e.key === 'ArrowRight' ? 1 : -1;
                const nextIdx = (curIdx + delta + curOpts.length) % curOpts.length;
                const targetOpt = curOpts[nextIdx];
                if (targetOpt) {
                  selectValue(targetOpt.value);
                  btnMap.get(String(targetOpt.value))?.focus?.();
                }
              }
            },
          });
          btnMap.set(key, btn);
        }

        const active = opt.value === modelValue;
        patchText(btn, opt.label);
        patchClasses(btn, { 'is-active': active });
        patchAttr(btn, 'disabled', Boolean(getProps().disabled));
        patchAttr(btn, 'aria-pressed', active ? 'true' : 'false');
        patchAttr(btn, 'data-seg-value', opt.value);
        patchAttr(btn, 'title', opt.title || null);
        orderedBtns.push(btn);
        if (active) {
          nextActiveBtn = btn;
        }
      }

      // Ensure gliderEl remains index 0 and buttons follow in exact option order
      if (rootEl.firstChild !== gliderEl) {
        rootEl.insertBefore(gliderEl, rootEl.firstChild);
      }
      for (let i = 0; i < orderedBtns.length; i++) {
        const targetNode = orderedBtns[i];
        const currentAtSlot = rootEl.children[i + 1] || null;
        if (currentAtSlot !== targetNode) {
          rootEl.insertBefore(targetNode, currentAtSlot);
        }
      }

      glider.setActiveButton(nextActiveBtn || orderedBtns[0] || null);
    }

    syncSegments();

    onCleanup(() => {
      glider.destroy();
    });

    return {
      el: rootEl,
      refs: { gliderEl, refreshGlider: () => glider.sync() },
      onPropsChange: syncSegments,
    };
  },
});
