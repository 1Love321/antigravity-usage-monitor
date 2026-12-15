/**
 * @fileoverview CLI 历史与用量报表 9 语言终端 / Hook 渲染器 (`usage-render.mjs`)。
 *
 * 纯计算模块（零磁盘 / 网络 I/O）：
 * - 复用 `shared/telemetry-display-rules.mjs` 色阶阈值与紧凑数值格式；
 * - 复用 `shared/currency-catalog.mjs` 多币种次级参考金额；
 * - 复用 `backend/cli/terminal.mjs` 的 `cliDisplayWidth` / `detectCliHostLocale` / `detectCliAsciiGlyphs`；
 * - 支持 24-bit ANSI（终端）、纯文本无转义（`agy` `PreInvocation` Hook）与旧版 Windows 控制台 ASCII 符号自动回退。
 */

import {
  formatConvertedApprox,
  normalizeDisplayCurrency,
} from '../../shared/currency-catalog.mjs';
import {
  normalizeLanguageSetting,
  normalizeTokenUnitMode,
  resolveLocaleFromLanguageTag,
} from '../../shared/settings-normalization.mjs';
import {
  classifyCacheTier,
  classifySpeedTier,
  classifyTtftTier,
  formatCompactCapsuleCost,
  formatCompactCapsuleTtft,
  formatCompactTokens,
} from '../../shared/telemetry-display-rules.mjs';
import {
  CLI_SGR_PALETTE,
  cliDisplayWidth,
  cliTierToSgr,
  detectCliAsciiGlyphs,
  detectCliHostLocale,
} from './terminal.mjs';

const CLI_USAGE_RENDER_COPY = Object.freeze({
  'zh-CN': {
    title: '用量与历史报表',
    currentSession: '当前会话',
    selectedSession: '指定会话',
    recentSession: '最近会话',
    noData: '暂无本地用量记录；开始一次对话后即可查看历史与汇总。',
    sessionNotFound: '当前会话暂未产生可统计的模型调用步骤。',
    tokens: 'Token',
    perf: '性能',
    cache: '缓存',
    speed: '速率',
    ttft: '首字',
    cost: '费用',
    saved: '省',
    context: '上下文',
    steps: '步',
    subagents: '子代理',
    anomalies: '异常',
    overview: '多周期汇总',
    today: '今天',
    d7: '近 7 天',
    d30: '近 30 天',
    all: '全部',
    calls: '调用',
    sessions: '会话',
    daily14: '近 14 天',
    models: '模型分布',
    sources: '客户端来源',
    workspaces: '高频项目',
    historyTitle: '历史会话记录',
    stepsTitle: '最近调用明细',
    quotaTitle: '实时配额池',
    quotaMissing: '暂无配额快照（打开桌面端/IDE 插件或等待后台守护同步后显示）。',
    quotaStale: '缓存较旧',
    quotaUsed: '已用',
    quotaRem: '余',
    week: '周',
    untitled: '(未命名会话)',
    deleted: '[已删会话]',
    moreTruncated: (n) => `... 另有 ${n} 项`,
    scanHint: (n) => `* 已实时补扫 ${n} 个近期本地库（超限部分已截断，运行桌面端可补全全量账本）`,
    hookFooter: '#usage · #history · #models · #steps · #quota  本地只读响应，0 模型消耗',
    justNow: '刚刚',
    minAgo: (n) => `${n}分钟前`,
    hourAgo: (n) => `${n}小时前`,
    dayAgo: (n) => `${n}天前`,
    ranges: { today: '今天', '24h': '近 24h', '5h': '近 5h', '7d': '近 7 天', '14d': '近 14 天', '30d': '近 30 天', all: '全部' },
    srcLabels: { cli: 'CLI', standalone: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'zh-TW': {
    title: '用量與歷史報表',
    currentSession: '目前對話',
    selectedSession: '指定對話',
    recentSession: '最近對話',
    noData: '尚無本機用量紀錄；開始一次對話後即可檢視歷史與彙總。',
    sessionNotFound: '目前對話尚未產生可統計的模型呼叫步驟。',
    tokens: 'Token',
    perf: '效能',
    cache: '快取',
    speed: '速率',
    ttft: '首字',
    cost: '費用',
    saved: '省',
    context: '上下文',
    steps: '步',
    subagents: '子代理',
    anomalies: '異常',
    overview: '多週期彙總',
    today: '今天',
    d7: '近 7 天',
    d30: '近 30 天',
    all: '全部',
    calls: '呼叫',
    sessions: '對話',
    daily14: '近 14 天',
    models: '模型分佈',
    sources: '用戶端來源',
    workspaces: '高頻專案',
    historyTitle: '歷史對話紀錄',
    stepsTitle: '最近呼叫明細',
    quotaTitle: '即時配額池',
    quotaMissing: '尚無配額快照。',
    quotaStale: '快取較舊',
    quotaUsed: '已用',
    quotaRem: '餘',
    week: '週',
    untitled: '(未命名對話)',
    deleted: '[已刪對話]',
    moreTruncated: (n) => `... 另有 ${n} 項`,
    scanHint: (n) => `* 已即時掃描 ${n} 個近期本機資料庫（其餘已截斷）`,
    hookFooter: '#usage · #history · #models · #steps · #quota  本機唯讀回應，0 模型消耗',
    justNow: '剛剛',
    minAgo: (n) => `${n}分鐘前`,
    hourAgo: (n) => `${n}小時前`,
    dayAgo: (n) => `${n}天前`,
    ranges: { today: '今天', '24h': '近 24h', '5h': '近 5h', '7d': '近 7 天', '14d': '近 14 天', '30d': '近 30 天', all: '全部' },
    srcLabels: { cli: 'CLI', standalone: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'en-US': {
    title: 'Usage & History',
    currentSession: 'Current Session',
    selectedSession: 'Selected Session',
    recentSession: 'Latest Session',
    noData: 'No local usage records yet; metrics appear once a model step completes.',
    sessionNotFound: 'No recorded model steps for this session yet.',
    tokens: 'Tokens',
    perf: 'Perf',
    cache: 'Cache',
    speed: 'Speed',
    ttft: 'TTFT',
    cost: 'Cost',
    saved: 'saved',
    context: 'Context',
    steps: 'steps',
    subagents: 'sub',
    anomalies: 'err',
    overview: 'Totals',
    today: 'Today',
    d7: '7 days',
    d30: '30 days',
    all: 'All',
    calls: 'Calls',
    sessions: 'Sess.',
    daily14: '14 days',
    models: 'Models',
    sources: 'Clients',
    workspaces: 'Workspaces',
    historyTitle: 'Recent Sessions',
    stepsTitle: 'Recent Steps',
    quotaTitle: 'Quota Pools',
    quotaMissing: 'No cached quota snapshot yet.',
    quotaStale: 'stale',
    quotaUsed: 'used',
    quotaRem: 'left',
    week: 'wk',
    untitled: '(untitled)',
    deleted: '[Deleted Session]',
    moreTruncated: (n) => `... +${n} more`,
    scanHint: (n) => `* Scanned ${n} uncached local DBs (capped for speed)`,
    hookFooter: '#usage · #history · #models · #steps · #quota  local read-only, 0 quota used',
    justNow: 'just now',
    minAgo: (n) => `${n}m ago`,
    hourAgo: (n) => `${n}h ago`,
    dayAgo: (n) => `${n}d ago`,
    ranges: { today: 'Today', '24h': '24h', '5h': '5h', '7d': '7d', '14d': '14d', '30d': '30d', all: 'All' },
    srcLabels: { cli: 'CLI', standalone: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'ja-JP': {
    title: '使用量と履歴',
    currentSession: '現在のセッション',
    selectedSession: '指定セッション',
    recentSession: '最新セッション',
    noData: 'ローカルの使用履歴がまだありません。',
    sessionNotFound: 'このセッションのモデル呼び出し履歴はまだありません。',
    tokens: 'トークン',
    perf: '性能',
    cache: 'キャッシュ',
    speed: '速度',
    ttft: '初回応答',
    cost: '費用',
    saved: '節約',
    context: 'コンテキスト',
    steps: '回',
    subagents: '子',
    anomalies: '異常',
    overview: '期間集計',
    today: '今日',
    d7: '7日間',
    d30: '30日間',
    all: '全期間',
    calls: '呼出',
    sessions: '会話',
    daily14: '14日間',
    models: 'モデル内訳',
    sources: 'クライアント',
    workspaces: 'ワークスペース',
    historyTitle: '最近のセッション履歴',
    stepsTitle: '最近のステップ詳細',
    quotaTitle: 'クォータ残量',
    quotaMissing: 'クォータのスナップショットがありません。',
    quotaStale: '古いキャッシュ',
    quotaUsed: '使用',
    quotaRem: '残',
    week: '週',
    untitled: '(無題)',
    deleted: '[削除済み]',
    moreTruncated: (n) => `... 他 ${n} 件`,
    scanHint: (n) => `* 未キャッシュのローカル DB を ${n} 件スキャン済み`,
    hookFooter: '#usage · #history · #models · #steps · #quota  ローカル応答・クォータ消費なし',
    justNow: 'たった今',
    minAgo: (n) => `${n}分前`,
    hourAgo: (n) => `${n}時間前`,
    dayAgo: (n) => `${n}日前`,
    ranges: { today: '今日', '24h': '24h', '5h': '5h', '7d': '7日', '14d': '14日', '30d': '30日', all: '全期間' },
    srcLabels: { cli: 'CLI', standalone: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'ko-KR': {
    title: '사용량 및 기록',
    currentSession: '현재 세션',
    selectedSession: '선택 세션',
    recentSession: '최근 세션',
    noData: '로컬 사용 기록이 아직 없습니다.',
    sessionNotFound: '현재 세션에 기록된 모델 호출이 아직 없습니다.',
    tokens: '토큰',
    perf: '성능',
    cache: '캐시',
    speed: '속도',
    ttft: 'TTFT',
    cost: '비용',
    saved: '절감',
    context: '컨텍스트',
    steps: '회',
    subagents: '서브',
    anomalies: '오류',
    overview: '기간별 집계',
    today: '오늘',
    d7: '7일',
    d30: '30일',
    all: '전체',
    calls: '호출',
    sessions: '세션',
    daily14: '14일',
    models: '모델 분포',
    sources: '클라이언트',
    workspaces: '워크스페이스',
    historyTitle: '최근 세션 기록',
    stepsTitle: '최근 호출 상세',
    quotaTitle: '할당량 풀',
    quotaMissing: '캐시된 할당량 스냅샷이 없습니다.',
    quotaStale: '오래된 캐시',
    quotaUsed: '사용',
    quotaRem: '잔여',
    week: '주',
    untitled: '(제목 없음)',
    deleted: '[삭제된 세션]',
    moreTruncated: (n) => `... 외 ${n}건`,
    scanHint: (n) => `* 최근 로컬 DB ${n}개 실시간 스캔 완료`,
    hookFooter: '#usage · #history · #models · #steps · #quota  로컬 응답 · 할당량 소모 없음',
    justNow: '방금',
    minAgo: (n) => `${n}분 전`,
    hourAgo: (n) => `${n}시간 전`,
    dayAgo: (n) => `${n}일 전`,
    ranges: { today: '오늘', '24h': '24h', '5h': '5h', '7d': '7일', '14d': '14일', '30d': '30일', all: '전체' },
    srcLabels: { cli: 'CLI', standalone: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'de-DE': {
    title: 'Nutzung & Verlauf',
    currentSession: 'Aktuelle Sitzung',
    selectedSession: 'Gewählte Sitzung',
    recentSession: 'Letzte Sitzung',
    noData: 'Noch keine lokalen Nutzungsdaten vorhanden.',
    sessionNotFound: 'Für diese Sitzung liegen noch keine Modellschritte vor.',
    tokens: 'Token',
    perf: 'Leist.',
    cache: 'Cache',
    speed: 'Tempo',
    ttft: 'TTFT',
    cost: 'Kosten',
    saved: 'gespart',
    context: 'Kontext',
    steps: 'Schr.',
    subagents: 'Sub',
    anomalies: 'Err',
    overview: 'Gesamt',
    today: 'Heute',
    d7: '7 Tage',
    d30: '30 Tage',
    all: 'Alle',
    calls: 'Aufrufe',
    sessions: 'Sitz.',
    daily14: '14 Tage',
    models: 'Modelle',
    sources: 'Clients',
    workspaces: 'Projekte',
    historyTitle: 'Letzte Sitzungen',
    stepsTitle: 'Letzte Schritte',
    quotaTitle: 'Kontingente',
    quotaMissing: 'Noch kein Kontingent-Snapshot vorhanden.',
    quotaStale: 'veraltet',
    quotaUsed: 'genutzt',
    quotaRem: 'frei',
    week: 'W',
    untitled: '(ohne Titel)',
    deleted: '[Gelöscht]',
    moreTruncated: (n) => `... +${n} weitere`,
    scanHint: (n) => `* ${n} lokale DBs live gescannt`,
    hookFooter: '#usage · #history · #models · #steps · #quota  lokal, 0 Kontingent',
    justNow: 'gerade eben',
    minAgo: (n) => `vor ${n}m`,
    hourAgo: (n) => `vor ${n}h`,
    dayAgo: (n) => `vor ${n}d`,
    ranges: { today: 'Heute', '24h': '24h', '5h': '5h', '7d': '7T', '14d': '14T', '30d': '30T', all: 'Alle' },
    srcLabels: { cli: 'CLI', standalone: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'fr-FR': {
    title: 'Utilisation & Historique',
    currentSession: 'Session actuelle',
    selectedSession: 'Session choisie',
    recentSession: 'Dernière session',
    noData: 'Aucune donnée locale enregistrée pour le moment.',
    sessionNotFound: 'Aucun appel modèle enregistré pour cette session.',
    tokens: 'Tokens',
    perf: 'Perf',
    cache: 'Cache',
    speed: 'Vitesse',
    ttft: 'TTFT',
    cost: 'Coût',
    saved: 'écon.',
    context: 'Contexte',
    steps: 'étapes',
    subagents: 'sous',
    anomalies: 'err',
    overview: 'Totaux',
    today: 'Aujourd.',
    d7: '7 jours',
    d30: '30 jours',
    all: 'Tout',
    calls: 'Appels',
    sessions: 'Sess.',
    daily14: '14 jours',
    models: 'Modèles',
    sources: 'Clients',
    workspaces: 'Projets',
    historyTitle: 'Sessions récentes',
    stepsTitle: 'Étapes récentes',
    quotaTitle: 'Quotas',
    quotaMissing: 'Aucun instantané de quota en cache.',
    quotaStale: 'ancien',
    quotaUsed: 'utilisé',
    quotaRem: 'reste',
    week: 'S',
    untitled: '(sans titre)',
    deleted: '[Supprimé]',
    moreTruncated: (n) => `... +${n} autres`,
    scanHint: (n) => `* ${n} bases locales analysées`,
    hookFooter: '#usage · #history · #models · #steps · #quota  local, 0 quota',
    justNow: 'à l’instant',
    minAgo: (n) => `il y a ${n}m`,
    hourAgo: (n) => `il y a ${n}h`,
    dayAgo: (n) => `il y a ${n}j`,
    ranges: { today: 'Aujourd.', '24h': '24h', '5h': '5h', '7d': '7j', '14d': '14j', '30d': '30j', all: 'Tout' },
    srcLabels: { cli: 'CLI', standalone: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'vi-VN': {
    title: 'Mức dùng & Lịch sử',
    currentSession: 'Phiên hiện tại',
    selectedSession: 'Phiên đã chọn',
    recentSession: 'Phiên gần nhất',
    noData: 'Chưa có dữ liệu sử dụng cục bộ; số liệu sẽ hiện sau bước gọi mô hình đầu tiên.',
    sessionNotFound: 'Phiên này chưa có bước gọi mô hình nào được ghi nhận.',
    tokens: 'Token',
    perf: 'Hiệu năng',
    cache: 'Cache',
    speed: 'Tốc độ',
    ttft: 'TTFT',
    cost: 'Chi phí',
    saved: 'tiết kiệm',
    context: 'Ngữ cảnh',
    steps: 'bước',
    subagents: 'phụ',
    anomalies: 'lỗi',
    overview: 'Tổng hợp',
    today: 'Hôm nay',
    d7: '7 ngày',
    d30: '30 ngày',
    all: 'Tất cả',
    calls: 'Lượt',
    sessions: 'Phiên',
    daily14: '14 ngày',
    models: 'Mô hình',
    sources: 'Nguồn',
    workspaces: 'Dự án',
    historyTitle: 'Phiên gần đây',
    stepsTitle: 'Bước gần đây',
    quotaTitle: 'Hạn mức',
    quotaMissing: 'Chưa có ảnh chụp hạn mức trong bộ nhớ đệm.',
    quotaStale: 'cũ',
    quotaUsed: 'đã dùng',
    quotaRem: 'còn',
    week: 'tuần',
    untitled: '(chưa đặt tên)',
    deleted: '[Đã xóa]',
    moreTruncated: (n) => `... +${n} mục nữa`,
    scanHint: (n) => `* Đã quét trực tiếp ${n} DB cục bộ chưa vào sổ`,
    hookFooter: '#usage · #history · #models · #steps · #quota  chỉ đọc cục bộ, 0 hạn mức',
    justNow: 'vừa xong',
    minAgo: (n) => `${n}p trước`,
    hourAgo: (n) => `${n}g trước`,
    dayAgo: (n) => `${n}ng trước`,
    ranges: { today: 'Hôm nay', '24h': '24h', '5h': '5h', '7d': '7ng', '14d': '14ng', '30d': '30ng', all: 'Tất cả' },
    srcLabels: { cli: 'CLI', standalone: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'ru-RU': {
    title: 'Расход и история',
    currentSession: 'Текущая сессия',
    selectedSession: 'Выбранная сессия',
    recentSession: 'Последняя сессия',
    noData: 'Локальных данных пока нет; статистика появится после первого вызова модели.',
    sessionNotFound: 'В этой сессии пока нет записанных шагов модели.',
    tokens: 'Токены',
    perf: 'Скорость',
    cache: 'Кэш',
    speed: 'Темп',
    ttft: 'TTFT',
    cost: 'Цена',
    saved: 'экон.',
    context: 'Контекст',
    steps: 'шаг.',
    subagents: 'суб',
    anomalies: 'ошиб.',
    overview: 'Итого',
    today: 'Сегодня',
    d7: '7 дней',
    d30: '30 дней',
    all: 'Все',
    calls: 'Вызовы',
    sessions: 'Сесс.',
    daily14: '14 дней',
    models: 'Модели',
    sources: 'Клиенты',
    workspaces: 'Проекты',
    historyTitle: 'Недавние сессии',
    stepsTitle: 'Последние шаги',
    quotaTitle: 'Пулы квот',
    quotaMissing: 'Кэшированный снимок квот отсутствует.',
    quotaStale: 'устарел',
    quotaUsed: 'исп.',
    quotaRem: 'ост.',
    week: 'нед',
    untitled: '(без названия)',
    deleted: '[Удалена]',
    moreTruncated: (n) => `... ещё ${n}`,
    scanHint: (n) => `* Досканировано ${n} локальных БД (лимит для скорости)`,
    hookFooter: '#usage · #history · #models · #steps · #quota  локально, 0 квоты',
    justNow: 'только что',
    minAgo: (n) => `${n}м назад`,
    hourAgo: (n) => `${n}ч назад`,
    dayAgo: (n) => `${n}д назад`,
    ranges: { today: 'Сегодня', '24h': '24ч', '5h': '5ч', '7d': '7д', '14d': '14д', '30d': '30д', all: 'Все' },
    srcLabels: { cli: 'CLI', standalone: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'it-IT': {
    title: 'Utilizzo & Cronologia',
    currentSession: 'Sessione attuale',
    selectedSession: 'Sessione scelta',
    recentSession: 'Ultima sessione',
    noData: 'Nessun dato locale registrato al momento; i dati appariranno dopo il primo passo del modello.',
    sessionNotFound: 'Nessun passo modello registrato per questa sessione.',
    tokens: 'Token',
    perf: 'Prest.',
    cache: 'Cache',
    speed: 'Velocità',
    ttft: 'TTFT',
    cost: 'Costo',
    saved: 'risp.',
    context: 'Contesto',
    steps: 'passi',
    subagents: 'sub',
    anomalies: 'err',
    overview: 'Totali',
    today: 'Oggi',
    d7: '7 giorni',
    d30: '30 giorni',
    all: 'Tutto',
    calls: 'Chiam.',
    sessions: 'Sess.',
    daily14: '14 giorni',
    models: 'Modelli',
    sources: 'Client',
    workspaces: 'Progetti',
    historyTitle: 'Sessioni recenti',
    stepsTitle: 'Passi recenti',
    quotaTitle: 'Quote',
    quotaMissing: 'Nessuna istantanea quota in cache.',
    quotaStale: 'datata',
    quotaUsed: 'usato',
    quotaRem: 'rim.',
    week: 'sett',
    untitled: '(senza titolo)',
    deleted: '[Eliminata]',
    moreTruncated: (n) => `... +${n} altri`,
    scanHint: (n) => `* ${n} DB locali scansionati`,
    hookFooter: '#usage · #history · #models · #steps · #quota  locale, 0 quota',
    justNow: 'adesso',
    minAgo: (n) => `${n}m fa`,
    hourAgo: (n) => `${n}h fa`,
    dayAgo: (n) => `${n}g fa`,
    ranges: { today: 'Oggi', '24h': '24h', '5h': '5h', '7d': '7g', '14d': '14g', '30d': '30g', all: 'Tutto' },
    srcLabels: { cli: 'CLI', standalone: 'App', ide: 'IDE', ssh: 'SSH' },
  },
});

const CLI_USAGE_ASCII_MAP = Object.freeze({
  '█': '#',
  '░': '-',
  '▁': '_',
  '▂': '.',
  '▃': ':',
  '▄': '-',
  '▅': '=',
  '▆': '+',
  '▇': '*',
  '·': '|',
  '─': '-',
  '↻': '~',
  '≈': '~',
  '↑': '^',
  '↓': 'v',
  '→': '>',
  '…': '.',
  '×': 'x',
  '’': "'",
});

function cliUsageToAsciiSafe(text) {
  return String(text || '').replace(/[█░▁-▇·─↻≈↑↓→…×’]/g, (ch) => CLI_USAGE_ASCII_MAP[ch] || ch);
}

function cliUsageResolveRenderLocale(explicitLang, settingsLang) {
  const raw = String(explicitLang || '').trim();
  if (raw && raw.toLowerCase() !== 'auto') {
    return resolveLocaleFromLanguageTag(raw, 'en-US');
  }
  const normSetting = normalizeLanguageSetting(settingsLang);
  return normSetting === 'auto' ? detectCliHostLocale() : normSetting;
}

function cliUsageTruncateCols(text, maxCols) {
  const str = String(text || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (maxCols <= 0 || cliDisplayWidth(str) <= maxCols) return str;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const w = cliDisplayWidth(ch) || 1;
    if (used + w > maxCols - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

function cliUsagePadRightCols(str, width) {
  const cur = cliDisplayWidth(str);
  return cur >= width ? str : `${str}${' '.repeat(width - cur)}`;
}

function cliUsagePadLeftCols(str, width) {
  const cur = cliDisplayWidth(str);
  return cur >= width ? str : `${' '.repeat(width - cur)}${str}`;
}

function cliUsageFormatAge(ageMs, w) {
  if (ageMs == null || !Number.isFinite(ageMs)) return '';
  const mins = Math.floor(ageMs / 60_000);
  if (mins < 1) return w.justNow;
  if (mins < 60) return w.minAgo(mins);
  if (mins < 1440) return w.hourAgo(Math.floor(mins / 60));
  return w.dayAgo(Math.floor(mins / 1440));
}

function cliUsageFormatCountdown(targetMs, nowMs) {
  if (!targetMs || !Number.isFinite(targetMs)) return '';
  const sec = Math.max(0, Math.round((targetMs - nowMs) / 1000));
  if (sec < 60) return '<1m';
  if (sec < 3600) return `${Math.ceil(sec / 60)}m`;
  if (sec < 86_400) return `${Math.floor(sec / 3600)}h${Math.floor((sec % 3600) / 60)}m`;
  return `${Math.floor(sec / 86_400)}d${Math.floor((sec % 86_400) / 3600)}h`;
}

function cliUsageFormatShortDateTime(tsMs, nowMs) {
  if (!tsMs || !Number.isFinite(tsMs) || tsMs <= 0) return '--';
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

function cliUsageRenderSparkline(values, ascii = false) {
  const ticks = ascii ? '.:-=+*#@' : '▁▂▃▄▅▆▇█';
  const zero = ascii ? '.' : '·';
  let maxVal = 0;
  for (const v of values) {
    if (v > maxVal) maxVal = v;
  }
  return values
    .map((v) => {
      if (!(v > 0) || !(maxVal > 0)) return zero;
      const idx = Math.min(ticks.length - 1, Math.floor((v / maxVal) * (ticks.length - 0.001)));
      return ticks[idx];
    })
    .join('');
}

function cliUsageQuotaPctSgr(remPct) {
  if (remPct == null) return CLI_SGR_PALETTE.muted;
  if (remPct <= 15) return `${CLI_SGR_PALETTE.bold}${CLI_SGR_PALETTE.danger}`;
  if (remPct <= 30) return `${CLI_SGR_PALETTE.bold}${CLI_SGR_PALETTE.warn}`;
  return CLI_SGR_PALETTE.good;
}

function cliUsageColWidth(minWidth, headerText, pad = 1) {
  return Math.max(minWidth, cliDisplayWidth(headerText) + pad);
}

/**
 * 将结构化 `report` 渲染为适合终端或 `agy` Hook 展示的紧凑多行文本。
 *
 * @param {object} report
 * @param {{
 *   language?: string,
 *   currency?: string,
 *   color?: boolean,
 *   ascii?: boolean,
 *   width?: number,
 *   forHook?: boolean,
 * }} [options={}]
 * @returns {string}
 */
export function renderCliUsageReport(
  report,
  {
    language = '',
    currency = '',
    color = false,
    ascii,
    width = 76,
    forHook = false,
  } = {}
) {
  const pal = CLI_SGR_PALETTE;
  const useAscii = typeof ascii === 'boolean' ? ascii : detectCliAsciiGlyphs();
  const locale = cliUsageResolveRenderLocale(language, report?.settings?.language);
  const w = CLI_USAGE_RENDER_COPY[locale] || CLI_USAGE_RENDER_COPY['en-US'];
  const displayCurrency = currency
    ? normalizeDisplayCurrency(currency)
    : report?.settings?.displayCurrency || 'auto';
  const tokenUnitMode = normalizeTokenUnitMode(report?.settings?.tokenUnitMode);
  const fmtTok = (n) => formatCompactTokens(n, { tokenUnitMode, locale });
  const fxStatus = report?.fxStatus || null;
  const maxWidth = Math.max(40, Math.min(140, Math.floor(Number(width) || 76)));
  const ruleWidth = Math.min(maxWidth, 64);

  const paint = (text, sgr) => (color && sgr ? `${sgr}${text}${pal.reset}` : String(text));
  const bold = (text, sgr = pal.bright) =>
    color ? `${pal.bold}${sgr}${text}${pal.reset}` : String(text);
  const dim = (text) => paint(text, pal.dim);
  const muted = (text) => paint(text, pal.muted);

  const fmtBucketCost = (usd, calls = 0, unpricedCalls = 0, withApprox = false) => {
    if (usd == null || !Number.isFinite(Number(usd))) return '--';
    const numUsd = Number(usd);
    const totalCalls = Number(calls || 0);
    const unpriced = Number(unpricedCalls || 0);
    // 严格遵守未定价模型不伪造 $0.00 的红线：全未定价显示 '--'，部分未定价在金额后标注 '+'
    if (unpriced > 0 && (unpriced >= totalCalls || !(numUsd > 0))) {
      return '--';
    }
    const base = formatCompactCapsuleCost(numUsd);
    const primary = unpriced > 0 && numUsd > 0 ? `${base}+` : base;
    if (!withApprox || !(numUsd > 0)) return primary;
    const approx = formatConvertedApprox(numUsd, {
      displayCurrency,
      locale,
      fxStatus,
    });
    return approx ? `${primary} (${approx})` : primary;
  };

  const view = report?.view || 'overview';
  const rangeLabel = w.ranges[report?.range] || report?.range || '7d';
  const sourceBadge =
    report?.source && report.source !== 'all'
      ? ` · ${w.srcLabels[report.source] || report.source}`
      : '';

  const lines = [
    `${bold(`Usage Monitor · ${w.title}`, pal.accent)}${dim(` · ${rangeLabel}${sourceBadge}`)}`,
    dim('─'.repeat(ruleWidth)),
  ];

  if (!report?.hasData && view !== 'quota') {
    lines.push(w.noData);
    if (forHook) {
      lines.push('', dim(w.hookFooter));
    }
    const emptyLines =
      color && forHook ? lines.map((line) => `${pal.reset}${line}${pal.reset}`) : lines;
    const raw = emptyLines.join('\n');
    return useAscii ? cliUsageToAsciiSafe(raw) : raw;
  }

  const pushSessionSection = (includeStepTable = false) => {
    const sess = report.session;
    if (!sess) {
      lines.push(w.sessionNotFound);
      return;
    }
    const heading =
      report.sessionLabelMode === 'selected'
        ? w.selectedSession
        : report.isCurrentSession
          ? w.currentSession
          : w.recentSession;
    const titlePart = sess.title
      ? ` · ${cliUsageTruncateCols(sess.title, Math.max(16, maxWidth - 36))}`
      : '';
    const srcTag = w.srcLabels[sess.appSource] || sess.appSource;
    lines.push(`${bold(heading)} ${muted(`[${srcTag}]`)}${dim(titlePart)}`);

    if (!(Number(sess.stepCount) > 0)) {
      lines.push(`  ${muted(w.sessionNotFound)}`);
      return;
    }

    const metaParts = [
      sess.model,
      `${sess.stepCount} ${w.steps}`,
      sess.subagentCount > 0 ? `${sess.subagentCount} ${w.subagents}` : '',
      sess.workspaceName ? cliUsageTruncateCols(sess.workspaceName, 22) : '',
    ].filter(Boolean);
    lines.push(`  ${muted(metaParts.join(' · '))}`);

    const tokParts = [
      `↑${bold(fmtTok(sess.inputTokens + sess.cacheReadTokens))}`,
      `↓${bold(fmtTok(sess.outputTokens))}`,
      dim(
        `(${w.cache} ${fmtTok(sess.cacheReadTokens)}${
          sess.thinkingTokens > 0 ? ` · think ${fmtTok(sess.thinkingTokens)}` : ''
        })`
      ),
    ];
    lines.push(`  ${cliUsagePadRightCols(w.tokens, 10)}${tokParts.join(' ')}`);

    const perfParts = [];
    if (sess.cacheHitPct != null) {
      perfParts.push(
        `${w.cache} ${paint(`${sess.cacheHitPct}%`, cliTierToSgr(classifyCacheTier(sess.cacheHitPct, sess.inputTokens + sess.cacheReadTokens)))}`
      );
    }
    if (sess.latestTps != null || sess.avgTps != null) {
      const spdVal = sess.latestTps ?? sess.avgTps;
      const spdText =
        sess.latestTps != null && sess.avgTps != null && Math.abs(sess.latestTps - sess.avgTps) >= 1
          ? `${sess.latestTps} t/s ${dim(`(avg ${sess.avgTps})`)}`
          : `${spdVal} t/s`;
      perfParts.push(`${w.speed} ${paint(spdText, cliTierToSgr(classifySpeedTier(spdVal)))}`);
    }
    if (sess.latestTtftSec != null || sess.avgTtftSec != null) {
      const ttftVal = sess.latestTtftSec ?? sess.avgTtftSec;
      perfParts.push(
        `${w.ttft} ${paint(formatCompactCapsuleTtft(ttftVal), cliTierToSgr(classifyTtftTier(ttftVal)))}`
      );
    }
    if (perfParts.length > 0) {
      lines.push(`  ${cliUsagePadRightCols(w.perf, 10)}${perfParts.join(dim(' · '))}`);
    }

    const costText = fmtBucketCost(sess.costUsd, sess.stepCount, sess.unpricedCalls, true);
    const costParts = [paint(costText, costText === '--' ? pal.muted : pal.cost)];
    if (sess.savedCostUsd >= 0.01) {
      costParts.push(dim(`${w.saved} ${formatCompactCapsuleCost(sess.savedCostUsd)}`));
    }
    if (sess.usedPct != null) {
      const ctxSgr = sess.usedPct >= 88 ? pal.danger : sess.usedPct >= 70 ? pal.warn : pal.accent;
      costParts.push(
        `${w.context} ${paint(`${Math.round(sess.usedPct)}%`, ctxSgr)}${
          sess.limitTokens ? dim(`/${fmtTok(sess.limitTokens)}`) : ''
        }`
      );
    }
    if (sess.anomalyCount > 0) {
      costParts.push(paint(`! ${w.anomalies}×${sess.anomalyCount}`, pal.warn));
    }
    lines.push(`  ${cliUsagePadRightCols(w.cost, 10)}${costParts.join(dim(' · '))}`);

    if (includeStepTable && Array.isArray(sess.recentSteps) && sess.recentSteps.length > 0) {
      let maxIdxW = 3;
      for (const st of sess.recentSteps) {
        const tag = st.isCompaction ? 'C' : st.isSubagent ? 'S' : '';
        const iw = cliDisplayWidth(`${st.index}${tag}`);
        if (iw > maxIdxW) maxIdxW = iw;
      }
      const idxW = Math.max(4, maxIdxW + 1);
      const cacheW = cliUsageColWidth(6, w.cache);
      const costW = cliUsageColWidth(8, w.cost);
      lines.push('', bold(`${w.stepsTitle} (${sess.recentSteps.length})`));
      lines.push(
        dim(
          `  ${cliUsagePadRightCols('#', idxW)}${cliUsagePadRightCols('Model', 18)}${cliUsagePadLeftCols('TPS', 7)}${cliUsagePadLeftCols('TTFT', 7)}${cliUsagePadLeftCols('Tok', 8)}${cliUsagePadLeftCols(w.cache, cacheW)}${cliUsagePadLeftCols(w.cost, costW)}`
        )
      );
      for (const st of sess.recentSteps) {
        const tag = st.isCompaction ? 'C' : st.isSubagent ? 'S' : '';
        const idxCol = cliUsagePadRightCols(`${st.index}${tag}`, idxW);
        const modCol = cliUsagePadRightCols(cliUsageTruncateCols(st.model, 17), 18);
        const tpsStr = st.tps != null ? `${st.tps}` : '--';
        const tpsCol = cliUsagePadLeftCols(
          paint(tpsStr, st.tps != null ? cliTierToSgr(classifySpeedTier(st.tps)) : pal.muted),
          7
        );
        const ttftStr = st.ttftSec != null ? formatCompactCapsuleTtft(st.ttftSec) : '--';
        const ttftCol = cliUsagePadLeftCols(
          paint(ttftStr, st.ttftSec != null ? cliTierToSgr(classifyTtftTier(st.ttftSec)) : pal.muted),
          7
        );
        const tokCol = cliUsagePadLeftCols(
          fmtTok(st.inputTokens + st.cacheReadTokens + st.outputTokens),
          8
        );
        const cacheCol = cliUsagePadLeftCols(
          st.cacheHitPct != null ? `${Math.round(st.cacheHitPct)}%` : '--',
          cacheW
        );
        const costCol = cliUsagePadLeftCols(
          st.costUsd != null ? formatCompactCapsuleCost(st.costUsd) : '--',
          costW
        );
        const tail = st.anomalyKind
          ? ` ${paint(`!${st.anomalyKind}`, pal.warn)}`
          : st.isReverted
            ? dim(' [rev]')
            : '';
        lines.push(`  ${idxCol}${modCol}${tpsCol}${ttftCol}${tokCol}${cacheCol}${costCol}${tail}`);
      }
    }
  };

  const pushWindowsSection = () => {
    const tokW = cliUsageColWidth(9, w.tokens);
    const cacheW = cliUsageColWidth(7, w.cache);
    const costW = cliUsageColWidth(10, w.cost);
    const callsW = cliUsageColWidth(7, w.calls);
    const sessW = cliUsageColWidth(7, w.sessions);
    lines.push('', bold(w.overview));
    lines.push(
      dim(
        `  ${cliUsagePadRightCols('', 10)}${cliUsagePadLeftCols(w.tokens, tokW)}${cliUsagePadLeftCols(w.cache, cacheW)}${cliUsagePadLeftCols(w.cost, costW)}${cliUsagePadLeftCols(w.calls, callsW)}${cliUsagePadLeftCols(w.sessions, sessW)}`
      )
    );
    const rows = [
      ['today', w.today],
      ['7d', w.d7],
      ['30d', w.d30],
      ['all', w.all],
    ];
    for (const [key, label] of rows) {
      const b = report.windows?.[key];
      if (!b) continue;
      const tokCol = cliUsagePadLeftCols(bold(fmtTok(b.totalTokens)), tokW);
      const cacheStr = b.cacheHitPct != null ? `${Math.round(b.cacheHitPct)}%` : '--';
      const cacheCol = cliUsagePadLeftCols(
        paint(cacheStr, b.cacheHitPct != null ? cliTierToSgr(classifyCacheTier(b.cacheHitPct)) : pal.muted),
        cacheW
      );
      const bCostText = fmtBucketCost(b.costUsd, b.calls, b.unpricedCalls, false);
      const costCol = cliUsagePadLeftCols(
        paint(bCostText, bCostText === '--' ? pal.muted : pal.cost),
        costW
      );
      const callsCol = cliUsagePadLeftCols(String(b.calls), callsW);
      const sessCol = cliUsagePadLeftCols(String(b.sessions), sessW);
      const approx =
        (key === 'today' || key === '30d') && bCostText !== '--' && Number(b.costUsd) > 0
          ? formatConvertedApprox(b.costUsd, { displayCurrency, locale, fxStatus })
          : '';
      const approxTail = approx && maxWidth >= 68 ? dim(`  ${approx}`) : '';
      lines.push(
        `  ${cliUsagePadRightCols(label, 10)}${tokCol}${cacheCol}${costCol}${callsCol}${sessCol}${approxTail}`
      );
    }
    if (Array.isArray(report.daily14) && report.daily14.length > 0) {
      const spark = cliUsageRenderSparkline(
        report.daily14.map((d) => d.totalTokens),
        useAscii
      );
      const firstDate = report.daily14[0]?.date?.slice(5) || '';
      const lastDate = report.daily14[report.daily14.length - 1]?.date?.slice(5) || '';
      lines.push(
        `  ${cliUsagePadRightCols(w.daily14, 10)}${paint(spark, pal.accent)}${dim(`  ${firstDate} → ${lastDate}`)}`
      );
    }
  };

  const pushModelsSection = (maxRows = 5, detailed = false) => {
    const list = Array.isArray(report.models) ? report.models : [];
    if (list.length === 0) {
      if (detailed) {
        lines.push('', `${bold(w.models)} ${dim(`· ${rangeLabel}`)}`, `  ${muted(w.noData)}`);
      }
      return;
    }
    lines.push('', `${bold(w.models)} ${dim(`· ${rangeLabel}`)}`);
    const visible = list.slice(0, maxRows);
    if (detailed) {
      const callsW = cliUsageColWidth(6, w.calls);
      const tokW = cliUsageColWidth(8, w.tokens);
      const cacheW = cliUsageColWidth(6, w.cache);
      const tpsW = 6;
      const costW = cliUsageColWidth(9, w.cost);
      const shareW = 6;
      lines.push(
        dim(
          `  ${cliUsagePadRightCols('Model', 22)}${cliUsagePadLeftCols(w.calls, callsW)}${cliUsagePadLeftCols(w.tokens, tokW)}${cliUsagePadLeftCols(w.cache, cacheW)}${cliUsagePadLeftCols('TPS', tpsW)}${cliUsagePadLeftCols(w.cost, costW)}${cliUsagePadLeftCols('%', shareW)}`
        )
      );
      for (const m of visible) {
        const nameCol = cliUsagePadRightCols(cliUsageTruncateCols(m.shortName || m.label, 21), 22);
        const callsCol = cliUsagePadLeftCols(String(m.calls), callsW);
        const tokCol = cliUsagePadLeftCols(fmtTok(m.totalTokens), tokW);
        const cacheCol = cliUsagePadLeftCols(
          m.cacheHitPct != null ? `${Math.round(m.cacheHitPct)}%` : '--',
          cacheW
        );
        const tpsCol = cliUsagePadLeftCols(m.avgTps != null ? `${m.avgTps}` : '--', tpsW);
        const mCostText = fmtBucketCost(m.costUsd, m.calls, m.unpricedCalls, false);
        const costCol = cliUsagePadLeftCols(
          paint(mCostText, mCostText === '--' ? pal.muted : pal.cost),
          costW
        );
        const shareCol = cliUsagePadLeftCols(`${Math.round(m.tokenSharePct)}%`, shareW);
        lines.push(`  ${nameCol}${callsCol}${tokCol}${cacheCol}${tpsCol}${costCol}${shareCol}`);
      }
    } else {
      for (const m of visible) {
        const filled = Math.max(0, Math.min(10, Math.round(m.tokenSharePct / 10)));
        const bar = `${paint('█'.repeat(filled), pal.accent)}${dim('░'.repeat(10 - filled))}`;
        const nameCol = cliUsagePadRightCols(cliUsageTruncateCols(m.shortName || m.label, 22), 23);
        const tokCol = cliUsagePadLeftCols(fmtTok(m.totalTokens), 7);
        const mCostText = fmtBucketCost(m.costUsd, m.calls, m.unpricedCalls, false);
        const costCol = cliUsagePadLeftCols(
          paint(mCostText, mCostText === '--' ? pal.muted : pal.cost),
          8
        );
        const pctCol = cliUsagePadLeftCols(`${Math.round(m.tokenSharePct)}%`, 4);
        lines.push(`  ${nameCol}${tokCol} ${costCol}  ${bar} ${pctCol}`);
      }
    }
    if (list.length > visible.length) {
      lines.push(`  ${dim(w.moreTruncated(list.length - visible.length))}`);
    }
  };

  const pushSourcesAndWorkspaces = () => {
    if (Array.isArray(report.sources) && report.sources.length > 1) {
      const parts = report.sources.map(
        (s) =>
          `${w.srcLabels[s.source] || s.source} ${fmtTok(s.totalTokens)} (${fmtBucketCost(s.costUsd, s.calls, s.unpricedCalls, false)})`
      );
      lines.push('', `${bold(w.sources)}  ${muted(parts.join(' · '))}`);
    }
    if (Array.isArray(report.workspaces) && report.workspaces.length > 0 && !forHook) {
      const topWs = report.workspaces
        .slice(0, 3)
        .map(
          (ws) =>
            `${cliUsageTruncateCols(ws.workspaceName, 18)} ${fmtBucketCost(ws.costUsd, ws.calls, ws.unpricedCalls, false)}`
        );
      lines.push(`${bold(w.workspaces)}  ${muted(topWs.join(' · '))}`);
    }
  };

  const pushHistorySection = () => {
    const list = Array.isArray(report.history) ? report.history : [];
    lines.push(
      '',
      `${bold(w.historyTitle)} ${dim(`(${list.length}/${report.historyTotalCount || list.length})`)}`
    );
    if (list.length === 0) {
      lines.push(`  ${muted(w.noData)}`);
      return;
    }
    const costW = cliUsageColWidth(8, w.cost);
    const titleWidth = Math.max(14, Math.min(28, maxWidth - (44 + costW)));
    lines.push(
      dim(
        `  ${cliUsagePadRightCols('Time', 12)}${cliUsagePadRightCols('Src', 5)}${cliUsagePadRightCols('Session', titleWidth + 1)}${cliUsagePadRightCols('Model', 13)}${cliUsagePadLeftCols('Tok', 7)}${cliUsagePadLeftCols(w.cost, costW)}`
      )
    );
    for (const item of list) {
      const timeCol = cliUsagePadRightCols(
        cliUsageFormatShortDateTime(item.lastModifiedMs, report.nowMs),
        12
      );
      const srcCol = cliUsagePadRightCols(w.srcLabels[item.appSource] || item.appSource, 5);
      const label = item.archived
        ? w.deleted
        : item.title || item.workspaceName || item.shortId || w.untitled;
      const titleCol = cliUsagePadRightCols(cliUsageTruncateCols(label, titleWidth), titleWidth + 1);
      const modCol = cliUsagePadRightCols(cliUsageTruncateCols(item.primaryModel, 12), 13);
      const tokCol = cliUsagePadLeftCols(fmtTok(item.totalTokens), 7);
      const hCostText = fmtBucketCost(item.costUsd, item.stepCount, item.unpricedCalls, false);
      const costCol = cliUsagePadLeftCols(
        paint(hCostText, hCostText === '--' ? pal.muted : pal.cost),
        costW
      );
      lines.push(`  ${dim(timeCol)}${muted(srcCol)}${titleCol}${muted(modCol)}${tokCol}${costCol}`);
    }
    if (report.historyTotalCount > list.length) {
      lines.push(`  ${dim(w.moreTruncated(report.historyTotalCount - list.length))}`);
    }
  };

  const pushQuotasSection = (explicitView = false) => {
    const q = report.quotas;
    if (!q || !Array.isArray(q.pools) || q.pools.length === 0) {
      if (explicitView) {
        lines.push('', bold(w.quotaTitle), `  ${muted(w.quotaMissing)}`);
      }
      return;
    }
    const ageText = q.ageMs != null ? cliUsageFormatAge(q.ageMs, w) : '';
    const freshness = [ageText, q.isStale && w.quotaStale].filter(Boolean).join(' · ');
    lines.push('', `${bold(w.quotaTitle)}${freshness ? dim(` · ${freshness}`) : ''}`);
    const showUsed = report?.settings?.quotaDisplayMode === 'used';
    for (const p of q.pools) {
      const segs = [];
      if (p.remaining5hPct != null) {
        const displayPct = showUsed ? 100 - p.remaining5hPct : p.remaining5hPct;
        const pctLabel = showUsed ? `${w.quotaUsed} ${displayPct}%` : `${w.quotaRem} ${displayPct}%`;
        const cd = p.reset5hMs ? cliUsageFormatCountdown(p.reset5hMs, report.nowMs) : '';
        const filledCells = Math.max(0, Math.min(10, Math.round(displayPct / 10)));
        const bar = explicitView
          ? ` ${paint('█'.repeat(filledCells), cliUsageQuotaPctSgr(p.remaining5hPct))}${dim('░'.repeat(10 - filledCells))}`
          : '';
        segs.push(
          `5h ${paint(pctLabel, cliUsageQuotaPctSgr(p.remaining5hPct))}${bar}${cd ? dim(` ↻${cd}`) : ''}`
        );
      }
      if (p.remainingWeeklyPct != null) {
        const displayPct = showUsed ? 100 - p.remainingWeeklyPct : p.remainingWeeklyPct;
        const pctLabel = showUsed ? `${w.quotaUsed} ${displayPct}%` : `${w.quotaRem} ${displayPct}%`;
        const cd = p.resetWeeklyMs ? cliUsageFormatCountdown(p.resetWeeklyMs, report.nowMs) : '';
        segs.push(
          `${w.week} ${paint(pctLabel, cliUsageQuotaPctSgr(p.remainingWeeklyPct))}${cd ? dim(` ↻${cd}`) : ''}`
        );
      }
      lines.push(
        `  ${cliUsagePadRightCols(bold(cliUsageTruncateCols(p.poolKey, 13)), 14)}${segs.join(dim(' · '))}`
      );
    }
  };

  if (view === 'history') {
    pushHistorySection();
  } else if (view === 'models') {
    pushModelsSection(report.limit || 12, true);
  } else if (view === 'steps') {
    pushSessionSection(true);
  } else if (view === 'quota') {
    pushQuotasSection(true);
  } else {
    pushSessionSection(false);
    pushWindowsSection();
    pushModelsSection(forHook ? 4 : 6, false);
    pushSourcesAndWorkspaces();
    pushQuotasSection(false);
  }

  if (report?.diagnostics?.liveScanTruncated) {
    lines.push('', dim(w.scanHint(report.diagnostics.liveScannedCount)));
  }
  if (forHook) {
    lines.push('', dim(w.hookFooter));
  }

  const finalLines =
    color && forHook ? lines.map((line) => `${pal.reset}${line}${pal.reset}`) : lines;
  const output = finalLines.join('\n');
  return useAscii ? cliUsageToAsciiSafe(output) : output;
}
