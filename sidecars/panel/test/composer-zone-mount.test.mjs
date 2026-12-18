import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import {
  CAPSULE_MOUNT_ZONES,
  COMPOSER_MOUNT_ZONES,
  DEFAULT_COMPOSER_MOUNT_ZONE,
  deriveMountSettingsFromItemZones,
  groupCapsuleItemsByZone,
  hasActiveComposerZoneItems,
  hasActiveTopbarZoneItems,
  normalizeCapsuleItemZones,
  normalizeStructurePresetSnapshot,
  resolveEffectiveCapsuleItemZone,
} from '../shared/settings-normalization.mjs';
import { normalizeFullSettings } from '../backend/settings/schema.mjs';
import { computeNextZoneLayout } from '../src/components/widgets/capsuleBarZoneDrag.js';
import { CapsuleBarWidget } from '../src/components/widgets/CapsuleBarWidget.js';
import { MountSettingsSection } from '../src/features/settings/MountSettingsSection.js';
import {
  computeCapsuleLayoutState,
  resolveComposerZoneTargets,
} from '../src/components/layout/overlayHostAnchors.js';
import { mountWindowOverlay } from '../src/components/layout/WindowOverlayShell.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { setI18nLanguage } from '../src/i18n/index.js';

function createV239ComposerDom(document, { includeContextIndicator = true, includeSendButton = true } = {}) {
  const titlebar = document.createElement('div');
  titlebar.className = '@container/titlebar flex items-center justify-between';
  titlebar.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 38, width: 1200, height: 38 });
  const tbTitle = document.createElement('div');
  tbTitle.textContent = 'Antigravity';
  const tbRight = document.createElement('div');
  tbRight.className = 'shrink-0 flex items-center gap-1';
  const openIdeBtn = document.createElement('button');
  openIdeBtn.textContent = 'Open IDE';
  openIdeBtn.getBoundingClientRect = () => ({ left: 1080, top: 6, right: 1150, bottom: 32, width: 70, height: 26 });
  tbRight.appendChild(openIdeBtn);
  titlebar.appendChild(tbTitle);
  titlebar.appendChild(tbRight);

  const composerCard = document.createElement('div');
  composerCard.className = 'rounded-2xl border p-2';
  composerCard.getBoundingClientRect = () => ({ left: 100, top: 660, right: 920, bottom: 770, width: 820, height: 110 });

  const editor = document.createElement('div');
  editor.setAttribute('contenteditable', 'true');
  editor.setAttribute('role', 'textbox');
  editor.getBoundingClientRect = () => ({ left: 112, top: 670, right: 908, bottom: 722, width: 796, height: 52 });
  composerCard.appendChild(editor);

  const footer = document.createElement('div');
  footer.className = 'agy-composer-footer @container/input-footer flex w-full items-center justify-between gap-1 p-0.5';
  footer.getBoundingClientRect = () => ({ left: 108, top: 730, right: 912, bottom: 762, width: 804, height: 32 });

  // Left group (Image 2): [+] [✦ Gemini 4 Neon Extra High ⌄]
  const leftGroup = document.createElement('div');
  leftGroup.className = 'flex min-w-0 flex-1 items-center gap-0';
  leftGroup.getBoundingClientRect = () => ({ left: 110, top: 732, right: 440, bottom: 760, width: 330, height: 28 });

  const addBtn = document.createElement('button');
  addBtn.setAttribute('aria-label', '添加 Context');
  addBtn.textContent = '+';
  addBtn.getBoundingClientRect = () => ({ left: 112, top: 732, right: 140, bottom: 760, width: 28, height: 28 });
  leftGroup.appendChild(addBtn);

  const hiddenInput = document.createElement('input');
  hiddenInput.setAttribute('hidden', '');
  leftGroup.appendChild(hiddenInput);

  const modelWrapper = document.createElement('div');
  modelWrapper.className = 'flex items-center gap-0 min-w-0';
  modelWrapper.getBoundingClientRect = () => ({ left: 144, top: 732, right: 344, bottom: 760, width: 200, height: 28 });
  const modelBtn = document.createElement('button');
  modelBtn.setAttribute('data-testid', 'model-selector-trigger');
  modelBtn.textContent = 'Gemini 4 Neon Extra High';
  modelBtn.getBoundingClientRect = () => ({ left: 144, top: 732, right: 344, bottom: 760, width: 200, height: 28 });
  modelWrapper.appendChild(modelBtn);
  leftGroup.appendChild(modelWrapper);

  // Right group (Image 1): [🛡️ 极速 ⌄] [○] [🎙️] [→]
  const rightGroup = document.createElement('div');
  rightGroup.className = 'shrink-0 flex items-center gap-0.5';
  rightGroup.getBoundingClientRect = () => ({ left: 720, top: 732, right: 910, bottom: 760, width: 190, height: 28 });

  const modeBtn = document.createElement('button');
  modeBtn.setAttribute('data-testid', 'permissions-selector-trigger');
  modeBtn.textContent = '极速';
  modeBtn.getBoundingClientRect = () => ({ left: 722, top: 732, right: 786, bottom: 760, width: 64, height: 28 });
  rightGroup.appendChild(modeBtn);

  let ctxBtn = null;
  if (includeContextIndicator) {
    ctxBtn = document.createElement('button');
    ctxBtn.setAttribute('data-testid', 'context-usage-indicator');
    ctxBtn.getBoundingClientRect = () => ({ left: 790, top: 732, right: 818, bottom: 760, width: 28, height: 28 });
    rightGroup.appendChild(ctxBtn);
  }

  const actionCluster = document.createElement('div');
  actionCluster.className = 'flex items-center gap-1.5';
  actionCluster.getBoundingClientRect = () => ({ left: 822, top: 732, right: 910, bottom: 760, width: 88, height: 28 });

  const voiceWrap = document.createElement('div');
  voiceWrap.className = 'relative flex items-center gap-1';
  const voiceBtn = document.createElement('button');
  voiceBtn.setAttribute('data-testid', 'voice-start-button');
  voiceBtn.getBoundingClientRect = () => ({ left: 846, top: 732, right: 874, bottom: 760, width: 28, height: 28 });
  voiceWrap.appendChild(voiceBtn);
  actionCluster.appendChild(voiceWrap);

  let sendBtn = null;
  if (includeSendButton) {
    sendBtn = document.createElement('button');
    sendBtn.setAttribute('data-testid', 'input-cancel-button');
    sendBtn.getBoundingClientRect = () => ({ left: 880, top: 732, right: 908, bottom: 760, width: 28, height: 28 });
    actionCluster.appendChild(sendBtn);
  }

  rightGroup.appendChild(actionCluster);
  footer.appendChild(leftGroup);
  footer.appendChild(rightGroup);
  composerCard.appendChild(footer);

  document.body.appendChild(titlebar);
  document.body.appendChild(composerCard);

  return {
    titlebar,
    tbRight,
    composerCard,
    footer,
    leftGroup,
    rightGroup,
    addBtn,
    modelWrapper,
    modelBtn,
    modeBtn,
    ctxBtn,
    actionCluster,
    voiceWrap,
    voiceBtn,
    sendBtn,
  };
}

test('capsuleItemZones normalization, grouping, canonical derivation, and preset snapshot round-trip', () => {
  assert.equal(CAPSULE_MOUNT_ZONES.length, 8);
  assert.equal(COMPOSER_MOUNT_ZONES.length, 7);

  const normalized = normalizeCapsuleItemZones({
    multi: 'composer_left_end',
    context: 'composer_right_after_mode',
    invalid_slot: 'composer_left_start',
    tps: 'invalid_zone',
  });
  assert.deepEqual(normalized, {
    multi: 'composer_left_end',
    context: 'composer_right_after_mode',
  });

  const full = normalizeFullSettings({
    windowMountMode: 'dual',
    topbarCapsuleSlots: ['tps', 'ttft', 'context'],
    capsuleItemZones: { context: 'composer_right_before_send', junk: 'topbar' },
  });
  assert.deepEqual(full.capsuleItemZones, { context: 'composer_right_before_send' });

  const preset = normalizeStructurePresetSnapshot({
    topbarCapsuleSlots: ['tps', 'context'],
    capsuleItemZones: { multi: 'composer_left_mid', context: 'composer_right_after_context' },
  });
  assert.deepEqual(preset.capsuleItemZones, {
    multi: 'composer_left_mid',
    context: 'composer_right_after_context',
  });

  assert.equal(
    resolveEffectiveCapsuleItemZone('tps', { windowMountMode: 'dual', capsuleItemZones: {} }),
    'topbar'
  );
  assert.equal(
    resolveEffectiveCapsuleItemZone('tps', { windowMountMode: 'composer', capsuleItemZones: {} }),
    DEFAULT_COMPOSER_MOUNT_ZONE
  );
  assert.equal(
    resolveEffectiveCapsuleItemZone('context', {
      windowMountMode: 'dual',
      capsuleItemZones: { context: 'composer_left_end' },
    }),
    'composer_left_end'
  );

  // Grouping preserves topbarCapsuleSlots order per zone
  const splitSettings = {
    windowMountMode: 'dual',
    topbarMultiSessionMode: 'show',
    topbarCapsuleSlots: ['tps', 'ttft', 'context', 'cost'],
    capsuleItemZones: {
      multi: 'composer_left_end',
      ttft: 'composer_right_after_mode',
      cost: 'composer_right_after_mode',
    },
  };
  const grouped = groupCapsuleItemsByZone(splitSettings);
  assert.equal(grouped.hasTopbarItems, true);
  assert.equal(grouped.hasComposerItems, true);
  assert.equal(grouped.isSplitAcrossZones, true);
  assert.deepEqual(grouped.topbarBucket.slots, ['tps', 'context']);
  assert.equal(grouped.topbarBucket.hasMulti, false);
  assert.equal(grouped.byZone.get('composer_left_end').hasMulti, true);
  assert.deepEqual(grouped.byZone.get('composer_right_after_mode').slots, ['ttft', 'cost']);
  assert.equal(hasActiveComposerZoneItems(splitSettings), true);
  assert.equal(hasActiveTopbarZoneItems(splitSettings), true);

  // Canonical derivation across all 4 cases
  assert.deepEqual(
    deriveMountSettingsFromItemZones(
      { multi: 'topbar', tps: 'topbar', context: 'topbar' },
      ['tps', 'context']
    ),
    { windowMountMode: 'dual', enableWindowOverlay: true, capsuleItemZones: {} }
  );
  assert.deepEqual(
    deriveMountSettingsFromItemZones(
      {
        multi: DEFAULT_COMPOSER_MOUNT_ZONE,
        tps: DEFAULT_COMPOSER_MOUNT_ZONE,
        context: DEFAULT_COMPOSER_MOUNT_ZONE,
      },
      ['tps', 'context']
    ),
    { windowMountMode: 'composer', enableWindowOverlay: true, capsuleItemZones: {} }
  );
  assert.deepEqual(
    deriveMountSettingsFromItemZones(
      { multi: 'composer_left_end', tps: 'composer_right_start', context: 'composer_right_before_send' },
      ['tps', 'context']
    ),
    {
      windowMountMode: 'composer',
      enableWindowOverlay: true,
      capsuleItemZones: {
        multi: 'composer_left_end',
        context: 'composer_right_before_send',
      },
    }
  );
  assert.deepEqual(
    deriveMountSettingsFromItemZones(
      { multi: 'topbar', tps: 'topbar', context: 'composer_right_after_mode' },
      ['tps', 'context']
    ),
    {
      windowMountMode: 'dual',
      enableWindowOverlay: true,
      capsuleItemZones: { context: 'composer_right_after_mode' },
    }
  );

  // computeNextZoneLayout covers cross-bar slot move, intra-zone reorder, multi move, and group move
  const movedSlot = computeNextZoneLayout({
    itemKind: 'slot',
    itemKey: 'context',
    sourceZoneId: 'topbar',
    targetZoneId: 'composer_right_after_mode',
    currentSlots: ['tps', 'ttft', 'context'],
    currentZonesByKey: { multi: 'topbar', tps: 'topbar', ttft: 'topbar', context: 'topbar' },
    currentMountMode: 'dual',
    currentPersistedZones: {},
    includeMulti: true,
  });
  assert.equal(movedSlot.changed, true);
  assert.equal(movedSlot.windowMountMode, 'dual');
  assert.deepEqual(movedSlot.capsuleItemZones, { context: 'composer_right_after_mode' });

  const movedGroup = computeNextZoneLayout({
    itemKind: 'group',
    sourceZoneId: 'topbar',
    targetZoneId: 'composer_left_end',
    currentSlots: ['tps', 'ttft'],
    currentZonesByKey: { multi: 'topbar', tps: 'topbar', ttft: 'topbar' },
    currentMountMode: 'dual',
    currentPersistedZones: {},
    includeMulti: true,
  });
  assert.equal(movedGroup.changed, true);
  assert.equal(movedGroup.windowMountMode, 'composer');
  assert.deepEqual(movedGroup.capsuleItemZones, {
    multi: 'composer_left_end',
    tps: 'composer_left_end',
    ttft: 'composer_left_end',
  });
});

test('resolveComposerZoneTargets maps all 7 Antigravity 2.39.0 .agy-composer-footer gaps and degrades gracefully when buttons are absent', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    location: { href: 'https://127.0.0.1:4314/', pathname: '/', search: '' },
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible', position: 'static', marginLeft: '0px' }),
  };

  try {
    const dom = createV239ComposerDom(document);
    const resolved = resolveComposerZoneTargets();
    assert.ok(resolved, 'Discovers Antigravity 2.39.0 composer footer context');

    assert.equal(resolved.zones.composer_left_start.targetContainer, dom.leftGroup);
    assert.equal(resolved.zones.composer_left_start.anchorNode, dom.addBtn);
    assert.equal(resolved.zones.composer_left_start.composerGroup, 'left');

    assert.equal(resolved.zones.composer_left_mid.targetContainer, dom.leftGroup);
    assert.equal(resolved.zones.composer_left_mid.anchorNode, dom.modelWrapper);
    assert.equal(resolved.zones.composer_left_mid.composerGroup, 'left');

    assert.equal(resolved.zones.composer_left_end.targetContainer, dom.leftGroup);
    assert.equal(resolved.zones.composer_left_end.anchorNode, null);
    assert.equal(resolved.zones.composer_left_end.insertAfterNode, dom.modelWrapper);
    assert.equal(resolved.zones.composer_left_end.composerGroup, 'left');

    assert.equal(resolved.zones.composer_right_start.targetContainer, dom.rightGroup);
    assert.equal(resolved.zones.composer_right_start.anchorNode, dom.modeBtn);
    assert.equal(resolved.zones.composer_right_start.composerGroup, 'right');

    assert.equal(resolved.zones.composer_right_after_mode.targetContainer, dom.rightGroup);
    assert.equal(resolved.zones.composer_right_after_mode.anchorNode, dom.ctxBtn);
    assert.equal(resolved.zones.composer_right_after_mode.composerGroup, 'right');

    assert.equal(resolved.zones.composer_right_after_context.targetContainer, dom.rightGroup);
    assert.equal(resolved.zones.composer_right_after_context.anchorNode, dom.actionCluster);
    assert.equal(resolved.zones.composer_right_after_context.composerGroup, 'right');

    assert.equal(resolved.zones.composer_right_before_send.targetContainer, dom.actionCluster);
    assert.equal(resolved.zones.composer_right_before_send.anchorNode, dom.sendBtn);
    assert.equal(resolved.zones.composer_right_before_send.composerGroup, 'right');

    // Graceful fallback when context indicator and send button are absent
    while (document.body.firstChild) {
      document.body.removeChild(document.body.firstChild);
    }
    const minimalDom = createV239ComposerDom(document, {
      includeContextIndicator: false,
      includeSendButton: false,
    });
    const minimalResolved = resolveComposerZoneTargets();
    assert.ok(minimalResolved, 'Still resolves all 7 zones on minimal composer footer');
    for (const zoneId of COMPOSER_MOUNT_ZONES) {
      assert.ok(minimalResolved.zones[zoneId]?.targetContainer, `${zoneId} resolves to a valid fallback container`);
    }
    assert.equal(minimalResolved.zones.composer_right_after_mode.targetContainer, minimalDom.rightGroup);
    assert.equal(minimalResolved.zones.composer_right_after_mode.anchorNode, minimalDom.actionCluster);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('WindowOverlayShell mounts multi-zone satellites across Top Bar and Antigravity 2.39.0 Composer Footer with adaptive single-graphic pills and clean teardown', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevTel = telemetryStore.getState();
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    location: { href: 'https://127.0.0.1:4314/', pathname: '/', search: '' },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible', position: 'static', marginLeft: '0px' }),
    __AGUsageMonitorBridge: {
      baseUrl: 'http://127.0.0.1:19000',
      token: 'test-token',
      bundleVersion: '1.6.3-test',
      stylesCss: '',
    },
  };

  let handle = null;
  try {
    setI18nLanguage('zh-CN');
    const dom = createV239ComposerDom(document);
    const baseTelemetry = {
      endpoint: { id: 'local', isRemote: false, label: 'Local' },
      settings: {
        language: 'zh-CN',
        windowMountMode: 'dual',
        enableWindowOverlay: true,
        capsuleHoverMode: 'slot',
        topbarMultiSessionMode: 'show',
        multiSessionCapsuleStyle: 'dot_only',
        topbarCapsuleSlots: ['tps', 'ttft', 'context'],
        capsuleSlotConfigs: {
          context: { density: 'compact', graphic: 'ring' },
        },
        capsuleItemZones: {},
      },
      activeConversation: {
        cascadeId: 'conv-1',
        latestTokPerSec: 68.4,
        latestTtftSec: 1.1,
        context: { totalTokens: 143360, limitTokens: 256000 },
      },
      runningConversations: [],
    };
    telemetryStore.setState({ telemetry: baseTelemetry, syncState: 'idle' }, { sync: true });
    handle = mountWindowOverlay();
    assert.ok(handle, 'Overlay mounted');

    // Fast path: single-zone topbar creates ZERO satellites and keeps multi-slot hover mode
    assert.equal(document.querySelectorAll('.wm-zone-satellite').length, 0);
    const primaryHost = document.getElementById('ag-usage-monitor-capsule');
    const primaryBtn = primaryHost.shadowRoot.querySelector('.wm-capsule-btn');
    assert.equal(primaryHost.parentNode, dom.tbRight);
    assert.equal(primaryHost.getAttribute('data-dock'), 'flow');
    assert.equal(primaryBtn.classList.contains('is-slot-hover-mode'), true, 'Multi-slot topbar keeps slot hover mode');
    assert.equal(primaryBtn.getAttribute('data-single-slot'), null);

    // Split across Top Bar (`tps`), Composer Left End (`multi`), Composer Right After Mode (`context` ring-only), Composer Right Before Send (`ttft`)
    telemetryStore.setState(
      {
        telemetry: {
          ...baseTelemetry,
          settings: {
            ...baseTelemetry.settings,
            capsuleItemZones: {
              multi: 'composer_left_end',
              context: 'composer_right_after_mode',
              ttft: 'composer_right_before_send',
            },
          },
        },
      },
      { sync: true }
    );

    const satellites = document.querySelectorAll('.wm-zone-satellite');
    assert.equal(satellites.length, 3, 'Creates exactly 3 lightweight satellites for the 3 active composer zones');

    const leftEndSat = satellites.find((el) => el.getAttribute('data-zone-id') === 'composer_left_end');
    const afterModeSat = satellites.find((el) => el.getAttribute('data-zone-id') === 'composer_right_after_mode');
    const beforeSendSat = satellites.find((el) => el.getAttribute('data-zone-id') === 'composer_right_before_send');

    assert.equal(leftEndSat.parentNode, dom.leftGroup);
    assert.equal(leftEndSat.getAttribute('data-dock'), 'composer');
    assert.equal(leftEndSat.getAttribute('data-composer-group'), 'left');
    assert.ok(leftEndSat.shadowRoot.querySelector('.wm-multi-btn'), 'multiBtn reparented into composer_left_end');

    assert.equal(afterModeSat.parentNode, dom.rightGroup);
    assert.equal(afterModeSat.getAttribute('data-dock'), 'composer');
    assert.equal(afterModeSat.getAttribute('data-composer-group'), 'right');
    assert.equal(afterModeSat.nextElementSibling, dom.ctxBtn, 'Docked right between 极速 and context indicator');
    const afterModeBtn = afterModeSat.shadowRoot.querySelector('.wm-capsule-btn');
    assert.equal(
      afterModeBtn.getAttribute('data-single-graphic'),
      '1',
      'Single graphic-only context ring in composer gets 28x28 circular icon fit'
    );
    assert.equal(
      afterModeBtn.getAttribute('data-single-slot'),
      '1',
      'Single-slot composer pill marks data-single-slot="1"'
    );
    assert.equal(
      afterModeBtn.classList.contains('is-slot-hover-mode'),
      false,
      'Single-slot zone flattens hover wrapper instead of nesting two pills'
    );
    const afterModeVisibleSeps = afterModeBtn.querySelectorAll('.wm-sep').filter((s) => !s.hasAttribute('hidden'));
    assert.equal(afterModeVisibleSeps.length, 0, 'Isolated slot has zero stray separators');

    assert.equal(beforeSendSat.parentNode, dom.actionCluster);
    assert.equal(beforeSendSat.nextElementSibling, dom.sendBtn, 'Docked right between mic and send button');
    assert.ok(beforeSendSat.shadowRoot.querySelector('.wm-cap-slot[data-metric="ttft"]'));
    const beforeSendBtn = beforeSendSat.shadowRoot.querySelector('.wm-capsule-btn');
    assert.equal(beforeSendBtn.classList.contains('is-slot-hover-mode'), false);
    assert.equal(beforeSendBtn.getAttribute('data-single-slot'), '1');

    // Hovering anywhere on a single-slot button (even outer button padding) activates its sole slot and highlights the outer button once
    beforeSendBtn.dispatchEvent({ type: 'mouseenter', target: beforeSendBtn, clientX: 640, clientY: 750 });
    assert.equal(handle.isHoverOpen(), true, 'Hovering outer area of single-slot button opens single-slot tooltip');
    assert.equal(
      beforeSendBtn.getAttribute('data-hover-active'),
      '1',
      'Single-slot button carries single-layer hover active attribute'
    );

    // Primary topbar host keeps only `tps` with no stray separator and also flattens to single-layer hover
    assert.equal(primaryHost.parentNode, dom.tbRight);
    assert.equal(primaryBtn.getAttribute('data-single-slot'), '1');
    assert.equal(primaryBtn.classList.contains('is-slot-hover-mode'), false);
    const primaryVisibleSeps = primaryBtn
      .querySelectorAll('.wm-sep')
      .filter((s) => !s.hasAttribute('hidden'));
    assert.equal(primaryVisibleSeps.length, 0);

    // Grouping 2 slots in one composer zone re-enables per-slot hover mode cleanly
    telemetryStore.setState(
      {
        telemetry: {
          ...baseTelemetry,
          settings: {
            ...baseTelemetry.settings,
            capsuleItemZones: {
              context: 'composer_right_after_mode',
              ttft: 'composer_right_after_mode',
            },
          },
        },
      },
      { sync: true }
    );
    const groupedAfterModeSat = document
      .querySelectorAll('.wm-zone-satellite')
      .find((el) => el.getAttribute('data-zone-id') === 'composer_right_after_mode');
    const groupedAfterModeBtn = groupedAfterModeSat.shadowRoot.querySelector('.wm-capsule-btn');
    assert.equal(groupedAfterModeBtn.getAttribute('data-single-slot'), null);
    assert.equal(
      groupedAfterModeBtn.classList.contains('is-slot-hover-mode'),
      true,
      'Multi-slot composer zone enables per-slot hover mode'
    );

    // Putting all 3 slots into composer_left_mid (while multi stays in topbar) keeps full `wide` layout
    // and assigns local data-vis-rank + data-sep-for-rank so no slots drop or leave orphan `||` separators
    telemetryStore.setState(
      {
        telemetry: {
          ...baseTelemetry,
          settings: {
            ...baseTelemetry.settings,
            capsuleItemZones: {
              tps: 'composer_left_mid',
              ttft: 'composer_left_mid',
              context: 'composer_left_mid',
            },
          },
        },
      },
      { sync: true }
    );
    const leftMidSat = document
      .querySelectorAll('.wm-zone-satellite')
      .find((el) => el.getAttribute('data-zone-id') === 'composer_left_mid');
    assert.ok(leftMidSat, 'Mounts 3-slot satellite in composer_left_mid');
    assert.equal(leftMidSat.parentNode, dom.leftGroup);
    assert.equal(leftMidSat.nextElementSibling, dom.modelWrapper);
    assert.equal(
      leftMidSat.getAttribute('data-layout'),
      'wide',
      'Left-group composer zone measures true footer slack instead of falsely collapsing via cRect.right - model.left'
    );
    const leftMidBtn = leftMidSat.shadowRoot.querySelector('.wm-capsule-btn');
    const leftMidSlots = leftMidBtn.querySelectorAll('.wm-cap-slot').filter((s) => !s.hasAttribute('hidden'));
    assert.deepEqual(
      leftMidSlots.map((s) => s.getAttribute('data-vis-rank')),
      ['1', '2', '3'],
      'Satellite slots receive per-zone local data-vis-rank 1..3'
    );
    const leftMidSeps = leftMidBtn.querySelectorAll('.wm-sep').filter((s) => !s.hasAttribute('hidden'));
    assert.deepEqual(
      leftMidSeps.map((s) => s.getAttribute('data-sep-for-rank')),
      ['2', '3'],
      'Satellite separators carry matching data-sep-for-rank to avoid stray || when narrowed'
    );

    // Reverting to single-zone topbar tears down all satellites immediately
    telemetryStore.setState(
      {
        telemetry: {
          ...baseTelemetry,
          settings: {
            ...baseTelemetry.settings,
            capsuleItemZones: {},
          },
        },
      },
      { sync: true }
    );
    assert.equal(document.querySelectorAll('.wm-zone-satellite').length, 0);

    handle.dispose();
    handle = null;
    assert.equal(document.getElementById('ag-usage-monitor-capsule'), null);
    assert.equal(document.getElementById('ag-usage-monitor-portal'), null);
    assert.equal(document.querySelectorAll('.wm-zone-satellite').length, 0);
  } finally {
    handle?.dispose?.();
    telemetryStore.setState(prevTel);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('Dual-bar CapsuleBarWidget renders Top Bar + 2.39.0 Composer Footer and supports 2D cross-bar drag for slots, multi badge, and whole group', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  };

  let widget = null;
  try {
    setI18nLanguage('zh-CN');
    const layoutCommits = [];
    const slotClicks = [];
    const multiClicks = [];

    widget = CapsuleBarWidget({
      onChangeMountLayout: (payload) => layoutCommits.push(payload),
      onClickSlot: (idx, key) => slotClicks.push({ idx, key }),
      onClickMulti: () => multiClicks.push(true),
    });
    document.body.appendChild(widget.el);

    const makeTelemetry = (settingsPatch = {}) => ({
      settings: {
        windowMountMode: 'dual',
        enableWindowOverlay: true,
        topbarMultiSessionMode: 'show',
        topbarCapsuleSlots: ['tps', 'ttft', 'context'],
        capsuleSlotConfigs: { context: { density: 'compact', graphic: 'ring' } },
        capsuleItemZones: {},
        ...settingsPatch,
      },
      activeConversation: {
        cascadeId: 'preview-1',
        latestTokPerSec: 68.4,
        latestTtftSec: 1.1,
        context: { totalTokens: 143360, limitTokens: 256000 },
      },
    });

    widget.refs.update({ data: makeTelemetry() });
    const { hostBarEl, topbarRowEl, composerRowEl, zoneElementsById, capsuleSlots, multiBtn } = widget.refs;

    assert.equal(hostBarEl.classList.contains('is-dual-stage'), true);
    assert.ok(topbarRowEl && composerRowEl, 'Renders both Top Bar and Composer Bottom Bar rows');
    assert.equal(zoneElementsById.size, 8, 'Mounts all 8 drop zones (topbar + 7 composer gaps)');
    assert.deepEqual(
      hostBarEl.querySelectorAll('.preview-composer-chip').map((c) => c.textContent.trim()),
      ['Carbon (High)']
    );
    assert.equal(
      hostBarEl.querySelector('.preview-composer-mode-label')?.textContent.trim(),
      '极速'
    );

    // Assign deterministic bounding boxes for the two stacked bars and 7 composer drop gaps
    topbarRowEl.getBoundingClientRect = () => ({ left: 20, top: 10, right: 500, bottom: 60, width: 480, height: 50 });
    composerRowEl.getBoundingClientRect = () => ({ left: 20, top: 76, right: 500, bottom: 132, width: 480, height: 56 });
    const composerZoneX = {
      composer_left_start: [24, 34],
      composer_left_mid: [64, 74],
      composer_left_end: [184, 194],
      composer_right_start: [240, 250],
      composer_right_after_mode: [320, 330],
      composer_right_after_context: [364, 374],
      composer_right_before_send: [410, 420],
    };
    for (const [zid, [l, r]] of Object.entries(composerZoneX)) {
      zoneElementsById.get(zid).getBoundingClientRect = () => ({
        left: l,
        top: 96,
        right: r,
        bottom: 124,
        width: r - l,
        height: 28,
      });
    }
    zoneElementsById.get('topbar').getBoundingClientRect = () => ({
      left: 220,
      top: 26,
      right: 490,
      bottom: 54,
      width: 270,
      height: 28,
    });

    // 1) Tap on slot 0 opens slot click menu without committing drag
    capsuleSlots[0].el.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 280, clientY: 40, preventDefault() {}, stopPropagation() {} });
    document.dispatchEvent({ type: 'pointerup', clientX: 281, clientY: 40 });
    assert.equal(slotClicks.length, 1);
    assert.equal(slotClicks[0].key, 'tps');
    assert.equal(layoutCommits.length, 0);

    // 2) Drag `context` slot from Top Bar down to `composer_right_after_mode` (between 极速 and ○)
    capsuleSlots[2].el.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 410, clientY: 40, preventDefault() {}, stopPropagation() {} });
    document.dispatchEvent({ type: 'pointermove', clientX: 325, clientY: 110, preventDefault() {} });
    assert.equal(hostBarEl.classList.contains('is-zone-dragging'), true);
    assert.equal(
      zoneElementsById.get('composer_right_after_mode').classList.contains('is-drop-active'),
      true
    );
    document.dispatchEvent({ type: 'pointerup', clientX: 325, clientY: 110 });
    assert.equal(hostBarEl.classList.contains('is-zone-dragging'), false);
    assert.equal(layoutCommits.length, 1);
    assert.equal(layoutCommits[0].windowMountMode, 'dual');
    assert.deepEqual(layoutCommits[0].capsuleItemZones, { context: 'composer_right_after_mode' });
    assert.equal(
      zoneElementsById.get('composer_right_after_mode').contains(capsuleSlots[2].el),
      true,
      'Context slot moves directly into the composer_right_after_mode preview slot'
    );
    assert.equal(
      zoneElementsById.get('composer_right_after_mode').querySelector('.wm-capsule-btn').getAttribute('data-single-graphic'),
      '1',
      'Ring-only context slot auto-adapts to 28x28 circular pill in composer preview'
    );

    // 3) Drag `multiBtn` down to `composer_left_end` (after model chip)
    multiBtn.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 240, clientY: 40, preventDefault() {}, stopPropagation() {} });
    document.dispatchEvent({ type: 'pointermove', clientX: 189, clientY: 110, preventDefault() {} });
    document.dispatchEvent({ type: 'pointerup', clientX: 189, clientY: 110 });
    assert.equal(layoutCommits.length, 2);
    assert.deepEqual(layoutCommits[1].capsuleItemZones, {
      multi: 'composer_left_end',
      context: 'composer_right_after_mode',
    });
    assert.equal(zoneElementsById.get('composer_left_end').contains(multiBtn), true);

    // 4) Drag remaining Top Bar group (`tps` + `ttft`) via group grip into `composer_right_start` -> auto-switches mountMode to `composer`
    const topbarGrip = zoneElementsById.get('topbar').querySelector('.preview-zone-group-grip');
    assert.equal(topbarGrip.hasAttribute('hidden'), false, 'Group drag grip visible for 2+ items in topbar');
    topbarGrip.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 230, clientY: 40, preventDefault() {}, stopPropagation() {} });
    document.dispatchEvent({ type: 'pointermove', clientX: 245, clientY: 110, preventDefault() {} });
    document.dispatchEvent({ type: 'pointerup', clientX: 245, clientY: 110 });
    assert.equal(layoutCommits.length, 3);
    assert.equal(layoutCommits[2].windowMountMode, 'composer', 'All items now in composer auto-switches mountMode to composer');
    assert.deepEqual(layoutCommits[2].capsuleItemZones, {
      multi: 'composer_left_end',
      context: 'composer_right_after_mode',
    });
  } finally {
    widget?.destroy?.();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('MountSettingsSection replaces Desktop/IDE mount dropdown with binary enable toggle and preserves dragged zones across off/on cycle', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    location: { href: 'https://127.0.0.1:4314/', pathname: '/', search: '' },
    addEventListener() {},
    removeEventListener() {},
  };

  let section = null;
  try {
    setI18nLanguage('zh-CN');
    const patches = [];
    section = MountSettingsSection({
      canvasMenu: { open: () => false, close: () => {}, isOpen: () => false },
      closeCanvasMenu: () => {},
      buildDraftTelemetry: () => ({
        settings: section.getDraftSettings(),
        activeConversation: { cascadeId: 'p1', latestTokPerSec: 60, latestTtftSec: 1.0, context: { totalTokens: 120000, limitTokens: 256000 } },
      }),
      isStructureVisible: () => true,
      persistStructurePatch: (_sec, patch) => {
        patches.push(patch);
      },
      onLayoutChange: () => {},
      refreshCliPreview: () => {},
    });
    section.setVisible(true);
    section.renderSettings(
      {
        windowMountMode: 'composer',
        enableWindowOverlay: true,
        topbarMultiSessionMode: 'show',
        topbarCapsuleSlots: ['tps', 'context'],
        capsuleItemZones: { multi: 'composer_left_end', context: 'composer_right_after_mode' },
      },
      { windowBridge: { state: 'active' }, hostPlatform: 'win32', quotas: null }
    );
    section.sync();

    const toggleEl = section.refs.windowMountToggle.el;
    const selectEl = section.refs.windowMountSelect.el;
    assert.equal(toggleEl.hasAttribute('hidden'), false, 'Binary mount toggle is visible on Desktop/IDE');
    assert.equal(selectEl.hasAttribute('hidden'), true, 'Legacy 3-way dropdown is hidden on Desktop/IDE');

    const [onBtn, offBtn] = toggleEl.querySelectorAll('.seg-btn');
    assert.equal(onBtn.classList.contains('is-active'), true);

    // Toggle OFF -> switches to sidebar without erasing dragged capsuleItemZones
    offBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(patches.length, 1);
    assert.deepEqual(patches[0], { windowMountMode: 'sidebar', enableWindowOverlay: false });
    assert.deepEqual(section.getDraftSettings().capsuleItemZones, {
      multi: 'composer_left_end',
      context: 'composer_right_after_mode',
    });

    // Toggle back ON -> restores composer mode with all dragged zones intact
    onBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(patches.length, 2);
    assert.deepEqual(patches[1], { windowMountMode: 'composer', enableWindowOverlay: true });
    assert.deepEqual(section.getDraftSettings().capsuleItemZones, {
      multi: 'composer_left_end',
      context: 'composer_right_after_mode',
    });
  } finally {
    section?.destroy?.();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('Dual-bar CapsuleBarWidget animates live intra-zone slot permutation, cross-zone parting, preview sync, and Escape revert without oscillation', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  };

  let widget = null;
  try {
    setI18nLanguage('zh-CN');
    const layoutCommits = [];
    const previewEvents = [];

    widget = CapsuleBarWidget({
      onChangeMountLayout: (payload) => layoutCommits.push(payload),
      onPreviewSlots: (slots) => previewEvents.push(slots),
    });
    document.body.appendChild(widget.el);

    const makeTelemetry = (settingsPatch = {}) => ({
      settings: {
        windowMountMode: 'dual',
        enableWindowOverlay: true,
        topbarMultiSessionMode: 'show',
        topbarCapsuleSlots: ['tps', 'ttft', 'context'],
        capsuleItemZones: {},
        ...settingsPatch,
      },
      activeConversation: {
        cascadeId: 'preview-intra',
        latestTokPerSec: 68.4,
        latestTtftSec: 1.1,
        context: { totalTokens: 143360, limitTokens: 256000 },
      },
    });

    widget.refs.update({ data: makeTelemetry() });
    const { topbarRowEl, composerRowEl, zoneElementsById, capsuleBtn, capsuleSlots, capsuleSeps } =
      widget.refs;

    topbarRowEl.getBoundingClientRect = () => ({
      left: 20,
      top: 10,
      right: 500,
      bottom: 50,
      width: 480,
      height: 40,
    });
    composerRowEl.getBoundingClientRect = () => ({
      left: 20,
      top: 60,
      right: 500,
      bottom: 116,
      width: 480,
      height: 56,
    });
    zoneElementsById.get('topbar').getBoundingClientRect = () => ({
      left: 240,
      top: 16,
      right: 480,
      bottom: 44,
      width: 240,
      height: 28,
    });
    capsuleBtn.getBoundingClientRect = () => ({
      left: 296,
      top: 19,
      right: 472,
      bottom: 41,
      width: 176,
      height: 22,
    });
    // Slot 0 (`tps`): [300, 352] (w=52, center=326)
    // Sep 0: [360, 361] (w=1)
    // Slot 1 (`ttft`): [369, 399] (w=30, center=384)
    // Sep 1: [407, 408] (w=1)
    // Slot 2 (`context`): [416, 466] (w=50, center=441)
    capsuleSlots[0].el.getBoundingClientRect = () => ({
      left: 300,
      top: 21,
      right: 352,
      bottom: 39,
      width: 52,
      height: 18,
    });
    capsuleSeps[0].getBoundingClientRect = () => ({
      left: 360,
      top: 24,
      right: 361,
      bottom: 36,
      width: 1,
      height: 12,
    });
    capsuleSlots[1].el.getBoundingClientRect = () => ({
      left: 369,
      top: 21,
      right: 399,
      bottom: 39,
      width: 30,
      height: 18,
    });
    capsuleSeps[1].getBoundingClientRect = () => ({
      left: 407,
      top: 24,
      right: 408,
      bottom: 36,
      width: 1,
      height: 12,
    });
    capsuleSlots[2].el.getBoundingClientRect = () => ({
      left: 416,
      top: 21,
      right: 466,
      bottom: 39,
      width: 50,
      height: 18,
    });

    // 1) Grab right side of `context` (startX=460, grabOffsetX=+19) and drag left by 80px (clientX=380 -> draggedCenter=361 < 384)
    capsuleSlots[2].el.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      clientX: 460,
      clientY: 30,
      preventDefault() {},
      stopPropagation() {},
    });
    document.dispatchEvent({ type: 'pointermove', clientX: 380, clientY: 32, preventDefault() {} });

    assert.equal(zoneElementsById.get('topbar').classList.contains('is-drag-source-zone'), true);
    assert.equal(capsuleSlots[1].el.classList.contains('is-drag-sibling'), true);
    assert.equal(capsuleSlots[2].el.classList.contains('is-drag-placeholder'), true);
    assert.equal(capsuleSlots[2].el.classList.contains('is-placeholder-active'), true);
    assert.equal(
      capsuleSlots[1].el.style.transform,
      'translate3d(67.00px, 0px, 0)',
      'Sibling `1.1s` slides right by (50 + 17)px to make room for `56%`'
    );
    assert.equal(
      capsuleSlots[2].el.style.transform,
      'translate3d(-47.00px, 0px, 0)',
      'Placeholder `56%` slides left by -(30 + 17)px into slot 2'
    );
    assert.equal(
      capsuleSeps[1].style.transform,
      'translate3d(20.00px, 0px, 0)',
      'Separator glides smoothly to new boundary between `56%` and `1.1s`'
    );
    assert.deepEqual(previewEvents, [['tps', 'context', 'ttft']], 'Fires live onPreviewSlots mid-drag');

    // Escape cancels and reverts preview + clears all transforms
    document.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {} });
    assert.deepEqual(
      previewEvents[previewEvents.length - 1],
      ['tps', 'ttft', 'context'],
      'Escape reverts onPreviewSlots to start order'
    );
    assert.equal(capsuleSlots[1].el.style.transform, '');
    assert.equal(capsuleSlots[2].el.style.transform, '');
    assert.equal(layoutCommits.length, 0);

    // 2) Drag `context` all the way to index 0 and drop -> commits ['context', 'tps', 'ttft']
    previewEvents.length = 0;
    capsuleSlots[2].el.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      clientX: 441,
      clientY: 30,
      preventDefault() {},
      stopPropagation() {},
    });
    document.dispatchEvent({ type: 'pointermove', clientX: 315, clientY: 30, preventDefault() {} });
    assert.deepEqual(previewEvents, [['context', 'tps', 'ttft']]);
    assert.equal(
      capsuleSlots[0].el.style.transform,
      'translate3d(67.00px, 0px, 0)',
      'First slot `68.4 t/s` also slides right when `56%` crosses to index 0'
    );
    document.dispatchEvent({ type: 'pointerup', clientX: 315, clientY: 30 });

    assert.equal(layoutCommits.length, 1);
    assert.deepEqual(layoutCommits[0].topbarCapsuleSlots, ['context', 'tps', 'ttft']);
    assert.deepEqual(layoutCommits[0].capsuleItemZones, {});

    // 3) Cross-zone parting: put `tps` and `ttft` in `composer_right_after_mode`, drag `context` from topbar between them
    widget.refs.update({
      data: makeTelemetry({
        topbarCapsuleSlots: ['tps', 'ttft', 'context'],
        capsuleItemZones: {
          tps: 'composer_right_after_mode',
          ttft: 'composer_right_after_mode',
        },
      }),
    });
    const afterModeZone = zoneElementsById.get('composer_right_after_mode');
    const afterModeBtn = afterModeZone.querySelector('.wm-capsule-btn');
    afterModeZone.getBoundingClientRect = () => ({
      left: 300,
      top: 76,
      right: 410,
      bottom: 104,
      width: 110,
      height: 28,
    });
    afterModeBtn.getBoundingClientRect = () => ({
      left: 304,
      top: 76,
      right: 406,
      bottom: 104,
      width: 102,
      height: 28,
    });
    // In `composer_right_after_mode`: slot 0 (`tps`) center=330, slot 1 (`ttft`) center=384
    capsuleSlots[0].el.getBoundingClientRect = () => ({
      left: 306,
      top: 82,
      right: 354,
      bottom: 98,
      width: 48,
      height: 16,
    });
    capsuleSlots[1].el.getBoundingClientRect = () => ({
      left: 368,
      top: 82,
      right: 400,
      bottom: 98,
      width: 32,
      height: 16,
    });
    capsuleSlots[2].el.getBoundingClientRect = () => ({
      left: 416,
      top: 21,
      right: 466,
      bottom: 39,
      width: 50,
      height: 18,
    });

    capsuleSlots[2].el.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      clientX: 441,
      clientY: 30,
      preventDefault() {},
      stopPropagation() {},
    });
    document.dispatchEvent({ type: 'pointermove', clientX: 358, clientY: 90, preventDefault() {} });
    assert.equal(
      capsuleSlots[0].el.style.transform,
      'translate3d(-5.00px, 0px, 0)',
      'Left slot in target composer zone parts left (-5px)'
    );
    assert.equal(
      capsuleSlots[1].el.style.transform,
      'translate3d(5.00px, 0px, 0)',
      'Right slot in target composer zone parts right (+5px)'
    );
    document.dispatchEvent({ type: 'pointerup', clientX: 358, clientY: 90 });

    assert.equal(layoutCommits.length, 2);
    assert.deepEqual(
      layoutCommits[1].topbarCapsuleSlots,
      ['tps', 'context', 'ttft'],
      'Inserts dropped slot right between `tps` and `ttft` inside target composer zone'
    );
    assert.equal(layoutCommits[1].windowMountMode, 'dual');
    assert.deepEqual(layoutCommits[1].capsuleItemZones, {
      tps: 'composer_right_after_mode',
      context: 'composer_right_after_mode',
      ttft: 'composer_right_after_mode',
    });
  } finally {
    widget?.destroy?.();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('computeCapsuleLayoutState collapses 5-slot compact capsules progressively by real width with hysteresis', () => {
  // Compact 5-slot composer layout (e.g. ● 1 + ◔ | 88.1 | 52.9 t/s | 4.5s | ○)
  const compactOpts = {
    showMulti: true,
    hasUpdate: false,
    slotWidths: [16, 30, 56, 32, 16],
    multiWidth: 34,
    multiMinimalWidth: 28,
    capsulePadWidth: 16,
    sepStride: 13,
    hostGap: 2,
  };
  // Required widths: 5 slots = 260, 4 slots = 231, 3 slots = 186, 2 slots = 117, minimal(1) = 68
  let st = computeCapsuleLayoutState(270, 'wide', compactOpts);
  assert.deepEqual(st, { mode: 'wide', maxSlots: null }, 'Compact 5 slots stay wide at 270px (vs legacy 372px cliff)');

  // Dropping just below 260px hides ONLY slot 5 (keeps 4 slots instead of dropping 3 at once)
  st = computeCapsuleLayoutState(245, st, compactOpts);
  assert.deepEqual(st, { mode: 'compact', maxSlots: 4 });

  // Inside 14px restore hysteresis band (260..273px): stays at 4 slots without flickering
  st = computeCapsuleLayoutState(268, st, compactOpts);
  assert.deepEqual(st, { mode: 'compact', maxSlots: 4 });

  // Past restore threshold (>= 274px): returns cleanly to wide
  st = computeCapsuleLayoutState(275, st, compactOpts);
  assert.deepEqual(st, { mode: 'wide', maxSlots: null });

  // Progressive tail-slot shrinking all the way down to ring-only
  st = computeCapsuleLayoutState(200, st, compactOpts);
  assert.deepEqual(st, { mode: 'compact', maxSlots: 3 });
  st = computeCapsuleLayoutState(140, st, compactOpts);
  assert.deepEqual(st, { mode: 'compact', maxSlots: 2 });
  st = computeCapsuleLayoutState(80, st, compactOpts);
  assert.deepEqual(st, { mode: 'minimal', maxSlots: 1 });
  st = computeCapsuleLayoutState(50, st, compactOpts);
  assert.deepEqual(st, { mode: 'ring-only', maxSlots: 1 });

  // Restoring from ring-only respects hysteresis per tier
  st = computeCapsuleLayoutState(75, st, compactOpts);
  assert.deepEqual(st, { mode: 'ring-only', maxSlots: 1 });
  st = computeCapsuleLayoutState(84, st, compactOpts);
  assert.deepEqual(st, { mode: 'minimal', maxSlots: 1 });
  st = computeCapsuleLayoutState(280, st, compactOpts);
  assert.deepEqual(st, { mode: 'wide', maxSlots: null });
});

test('WindowOverlayShell composer capsule ignores empty flex-1 spacers, stays wide for compact 5-slot bars on narrow sidebars, and shrinks progressively', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevResizeObserver = globalThis.ResizeObserver;
  const prevMutationObserver = globalThis.MutationObserver;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  const { document } = createMockDom();
  const resizeCbs = [];
  class FakeResizeObserver {
    constructor(cb) {
      resizeCbs.push(cb);
      this.observed = new Set();
    }
    observe(el) {
      this.observed.add(el);
    }
    disconnect() {
      this.observed.clear();
    }
  }
  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  let footerWidth = 560;
  const dom = createV239ComposerDom(document, {
    includeContextIndicator: false,
    includeSendButton: true,
  });
  // Remove modeBtn so rightGroup matches narrow VS Code composer footer ([mic] [stop] ~62px)
  dom.modeBtn.remove();
  const editorEl = dom.composerCard.querySelector('[contenteditable="true"]');
  editorEl.getBoundingClientRect = () => ({
    left: 4,
    top: 670,
    right: footerWidth - 4,
    bottom: 722,
    width: footerWidth - 8,
    height: 52,
  });
  dom.addBtn.getBoundingClientRect = () => ({
    left: 4,
    top: 732,
    right: 32,
    bottom: 760,
    width: 28,
    height: 28,
  });
  dom.voiceBtn.getBoundingClientRect = () => ({
    left: footerWidth - 62,
    top: 732,
    right: footerWidth - 34,
    bottom: 760,
    width: 28,
    height: 28,
  });
  dom.voiceBtn.parentNode.getBoundingClientRect = () => ({
    left: footerWidth - 62,
    top: 732,
    right: footerWidth - 34,
    bottom: 760,
    width: 28,
    height: 28,
  });
  dom.sendBtn.getBoundingClientRect = () => ({
    left: footerWidth - 30,
    top: 732,
    right: footerWidth - 2,
    bottom: 760,
    width: 28,
    height: 28,
  });
  dom.actionCluster.getBoundingClientRect = () => ({
    left: footerWidth - 64,
    top: 732,
    right: footerWidth - 2,
    bottom: 760,
    width: 62,
    height: 28,
  });
  dom.rightGroup.getBoundingClientRect = () => ({
    left: footerWidth - 64,
    top: 732,
    right: footerWidth - 2,
    bottom: 760,
    width: 62,
    height: 28,
  });
  // Stretch modelWrapper via flex-1 and inject an empty flex-1 spacer between left & right groups
  dom.modelWrapper.className = 'flex flex-1 items-center gap-0 min-w-0';
  dom.modelWrapper.getBoundingClientRect = () => ({
    left: 40,
    top: 732,
    right: 360,
    bottom: 760,
    width: 320,
    height: 28,
  });
  dom.modelBtn.getBoundingClientRect = () => ({
    left: 40,
    top: 732,
    right: 220,
    bottom: 760,
    width: 180,
    height: 28,
  });
  const emptySpacer = document.createElement('div');
  emptySpacer.className = 'flex-1';
  emptySpacer.getBoundingClientRect = () => ({
    left: 224,
    top: 732,
    right: footerWidth - 68,
    bottom: 760,
    width: Math.max(0, footerWidth - 292),
    height: 28,
  });
  dom.footer.insertBefore(emptySpacer, dom.rightGroup);
  dom.footer.getBoundingClientRect = () => ({
    left: 0,
    top: 730,
    right: footerWidth,
    bottom: 762,
    width: footerWidth,
    height: 32,
  });
  dom.composerCard.getBoundingClientRect = () => ({
    left: 0,
    top: 660,
    right: footerWidth,
    bottom: 770,
    width: footerWidth,
    height: 110,
  });

  const windowObj = {
    innerWidth: footerWidth,
    innerHeight: 800,
    location: { pathname: '/c/11111111-2222-3333-4444-555555555555', search: '' },
    __AGUsageMonitorBridge: {
      port: 0,
      token: '',
      bundleVersion: '1.6.4-test',
      stylesCss: '',
    },
    getComputedStyle: (el) => {
      const cls = String(el?.className || '');
      if (cls.includes('agy-composer-footer')) {
        return { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', paddingLeft: '2px', paddingRight: '2px' };
      }
      if (cls.includes('flex-1')) {
        return { display: 'flex', flexDirection: 'row', flexGrow: '1' };
      }
      if (cls.includes('flex')) {
        return { display: 'flex', flexDirection: 'row' };
      }
      return { display: 'block' };
    },
    addEventListener() {},
    removeEventListener() {},
  };

  globalThis.document = document;
  globalThis.window = windowObj;
  globalThis.ResizeObserver = FakeResizeObserver;
  globalThis.MutationObserver = FakeMutationObserver;
  globalThis.requestAnimationFrame = (fn) => {
    fn();
    return 0;
  };
  globalThis.cancelAnimationFrame = () => {};
  setI18nLanguage('zh-CN');

  const baseTelemetry = {
    activeConversation: {
      cascadeId: '11111111-2222-3333-4444-555555555555',
      title: 'Narrow Sidebar Test',
      tps: 82.6,
      avgTps: 82.6,
      ttftMs: 5500,
      avgTtftMs: 5500,
      cacheHitRate: 0.969,
      cacheHitPct: 96.9,
      context: { totalTokens: 64000, limitTokens: 256000 },
      steps: [
        {
          step: 1,
          tps: 82.6,
          ttftMs: 5500,
          cacheHitPct: 96.9,
          promptTokens: 64000,
          cachedTokens: 62016,
          completionTokens: 240,
        },
      ],
      isRunning: false,
    },
    runningConversations: [{ cascadeId: '11111111-2222-3333-4444-555555555555', isRunning: true }],
    quotas: {
      pools: [{ poolKey: 'Gemini', label: 'Gemini', remainingFraction: 0.85, resetTime: '' }],
    },
    settings: {
      windowMountMode: 'composer',
      enableWindowOverlay: true,
      capsuleHoverMode: 'overview',
      topbarMultiSessionMode: 'show',
      showTopbarMultiSession: true,
      multiSessionCapsuleStyle: 'compact_count',
      topbarCapsuleSlots: ['context', 'cache_hit', 'tps', 'ttft', 'gemini_5h'],
      capsuleSlotConfigs: {
        context: { density: 'compact', graphic: 'ring' },
        cache_hit: { density: 'compact', graphic: 'text' },
        ttft: { density: 'compact', graphic: 'text' },
        gemini_5h: { density: 'compact', graphic: 'ring' },
      },
      capsuleItemZones: {},
    },
    cloudStatus: { updateAvailable: false },
  };
  telemetryStore.setState({ telemetry: baseTelemetry, syncState: 'synced' }, { sync: true });

  let ov = null;
  try {
    ov = mountWindowOverlay();
    const capHost = document.getElementById('ag-usage-monitor-capsule');
    assert.ok(capHost, 'Primary composer capsule mounted');

    // Attach realistic measured DOM widths matching BoyLee's 5 compact slots + ● 1
    const capBtn = capHost.shadowRoot.querySelector('.wm-capsule-btn');
    const multiBtn = capHost.shadowRoot.querySelector('.wm-multi-btn');
    const activeSlots = Array.from(capBtn.querySelectorAll('.wm-cap-slot')).filter(
      (s) => !s.hasAttribute('hidden') && s.getAttribute('data-vis-rank')
    );
    assert.equal(activeSlots.length, 5);
    const slotRealWidths = [16, 30, 56, 32, 16];
    for (let i = 0; i < activeSlots.length; i += 1) {
      const w = slotRealWidths[i];
      activeSlots[i].getBoundingClientRect = () => ({ left: 0, top: 0, right: w, bottom: 16, width: w, height: 16 });
    }
    capBtn.offsetWidth = 218;
    capBtn.getBoundingClientRect = () => {
      const mode = capHost.getAttribute('data-layout') || 'wide';
      const maxS = Number(capHost.getAttribute('data-max-slots') || 0);
      const count = mode === 'wide' ? 5 : mode === 'compact' ? maxS || 2 : 1;
      const sum = slotRealWidths.slice(0, count).reduce((a, b) => a + b, 0);
      const w = 16 + sum + Math.max(0, count - 1) * 13;
      return { left: 0, top: 0, right: w, bottom: 28, width: w, height: 28 };
    };
    multiBtn.getBoundingClientRect = () => ({ left: 0, top: 0, right: 34, bottom: 28, width: 34, height: 28 });

    const triggerResize = () => {
      for (const cb of resizeCbs) cb();
    };
    // Re-trigger responsive measurement with realistic DOM metrics at narrow footerWidth = 560px
    // hostOccupied = 28 (add) + 180 (modelBtn, NOT stretched 320px wrapper, NOT emptySpacer!) + 56 (voiceWrap + sendBtn) = 264
    // avail = 560 - 264 - 12 = 284px >= 260px -> stays wide!
    triggerResize();
    assert.equal(
      capHost.getAttribute('data-layout'),
      'wide',
      'Narrow 560px composer footer keeps all 5 compact slots wide instead of collapsing at 372px'
    );
    assert.equal(capHost.getAttribute('data-max-slots'), null);

    // Narrow to 520px -> avail = 244px (< 260, >= 231) -> collapses ONLY slot 5 (keeps 4 slots)
    footerWidth = 520;
    triggerResize();
    assert.equal(capHost.getAttribute('data-layout'), 'compact');
    assert.equal(capHost.getAttribute('data-max-slots'), '4');

    // Narrow to 475px -> avail = 199px (< 231, >= 186) -> collapses slots 4 & 5 (keeps 3 slots)
    footerWidth = 475;
    triggerResize();
    assert.equal(capHost.getAttribute('data-layout'), 'compact');
    assert.equal(capHost.getAttribute('data-max-slots'), '3');

    // Narrow to 415px -> avail = 139px (< 186, >= 117) -> keeps 2 slots
    footerWidth = 415;
    triggerResize();
    assert.equal(capHost.getAttribute('data-layout'), 'compact');
    assert.equal(capHost.getAttribute('data-max-slots'), '2');

    // Widen back to 560px -> avail = 284px >= 260 + 14 -> restores all 5 slots cleanly
    footerWidth = 560;
    triggerResize();
    assert.equal(capHost.getAttribute('data-layout'), 'wide');
    assert.equal(capHost.getAttribute('data-max-slots'), null);
  } finally {
    ov?.dispose?.();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.ResizeObserver = prevResizeObserver;
    globalThis.MutationObserver = prevMutationObserver;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});
