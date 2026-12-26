// API配置管理器主体（fixed.11 起由 index.js 加载壳热更拉取本文件；本地内置副本作断网回退）
import { extension_settings, renderExtensionTemplateAsync } from '../../../../../scripts/extensions.js';
import { eventSource, event_types, saveSettingsDebounced, getRequestHeaders } from '../../../../../script.js';
import { SECRET_KEYS, writeSecret, findSecret, readSecretState, secret_state } from '../../../../../scripts/secrets.js';

// Import rotateSecret if available (added in newer SillyTavern versions)
let rotateSecret = null;
let deleteSecretFn = null;
try {
    const secretsModule = await import('../../../../../scripts/secrets.js');
    rotateSecret = secretsModule.rotateSecret || null;
    deleteSecretFn = secretsModule.deleteSecret || null;
} catch (e) {
    console.log('rotateSecret not available in this SillyTavern version');
}
import { oai_settings } from '../../../../../scripts/openai.js';

// 扩展名称
const MODULE_NAME = 'api-config-manager';

const CHAT_COMPLETION_SOURCES = {
    CUSTOM: 'custom',
    MAKERSUITE: 'makersuite',
};

const SOURCE_LABELS = {
    [CHAT_COMPLETION_SOURCES.CUSTOM]: 'Custom (OpenAI兼容)',
    [CHAT_COMPLETION_SOURCES.MAKERSUITE]: 'Google AI Studio',
};

const SOURCE_MODEL_SELECTORS = {
    [CHAT_COMPLETION_SOURCES.CUSTOM]: '#model_custom_select',
    [CHAT_COMPLETION_SOURCES.MAKERSUITE]: '#model_google_select',
};

const SOURCE_MODEL_SETTING_KEYS = {
    [CHAT_COMPLETION_SOURCES.CUSTOM]: 'custom_model',
    [CHAT_COMPLETION_SOURCES.MAKERSUITE]: 'google_model',
};

const SOURCE_SECRET_KEYS = {
    [CHAT_COMPLETION_SOURCES.CUSTOM]: SECRET_KEYS.CUSTOM,
    [CHAT_COMPLETION_SOURCES.MAKERSUITE]: SECRET_KEYS.MAKERSUITE,
};

// 扩展信息
const EXTENSION_INFO = {
    name: 'API配置管理器',
    version: '1.3.1-fixed.14',
    author: 'Lorenzzz-Elio, fixed by nekomuse97',
    repository: 'https://github.com/nekomuse97/api-config-manager-fixed'
};

// 本扩展在 third-party 下的目录名：从自身模块 URL 推导，
// 云酒馆装的是 api-config-manager-fixed，本地可能是 api-config-manager，都能认。
function getSelfFolderName() {
    try {
        const parts = new URL(import.meta.url).pathname.split('/').filter(Boolean);
        const idx = parts.lastIndexOf('third-party');
        if (idx >= 0 && parts[idx + 1]) return decodeURIComponent(parts[idx + 1]);
    } catch (e) { /* fall through */ }
    return 'api-config-manager-fixed';
}

// 查 /api/extensions/discover 判本扩展是 global 还是 local（猫窝卡带同款做法）
async function resolveSelfExtension() {
    const folderName = getSelfFolderName();
    let isGlobal = false;
    try {
        const resp = await fetch('/api/extensions/discover', { headers: getRequestHeaders() });
        if (resp.ok) {
            const list = await resp.json();
            const match = Array.isArray(list)
                ? list.find(x => x && (x.name === `third-party/${folderName}` || x.name === folderName))
                : null;
            if (match) isGlobal = match.type === 'global';
        }
    } catch (e) { /* discover 失败按 local 处理，服务端会再校验 */ }
    return { folderName, isGlobal };
}

// 默认设置
const defaultSettings = {
    configs: [],
    collapsedGroups: {},
    groupSnapshots: [], // 分组快照：只存分组归属，可多份，随时一键恢复原始杂乱分组
    clipboardStash: '' // 剪切板暂存，持久保存，断网刷新不丢
};

// 内置地址模板（2026-12-21 查官方文档）：群友只发 key 时选模板贴 key 保存
const URL_TEMPLATES = [
    { name: '火山方舟 Coding Plan', url: 'https://ark.cn-beijing.volces.com/api/coding/v3', hint: 'Coding Plan 专用 /api/coding/v3；别填普通 /api/v3，不走套餐额度另收费' },
    { name: '火山方舟 Agent Plan', url: 'https://ark.cn-beijing.volces.com/api/plan/v3', hint: 'Agent Plan 专用 /api/plan/v3，专属 key 与普通方舟 key 不通用' },
    { name: '火山方舟普通API', url: 'https://ark.cn-beijing.volces.com/api/v3', hint: '普通按量 /api/v3，不是套餐额度' },
    { name: 'OpenCode Go', url: 'https://opencode.ai/zen/go/v1', hint: 'Go 订阅线 zen/go/v1' },
    { name: 'OpenCode Zen', url: 'https://opencode.ai/zen/v1', hint: 'Zen 按量线 zen/v1，免费模型也在这条' },
    { name: '硅基流动国内站', url: 'https://api.siliconflow.cn/v1', hint: '国内站 .cn/v1，模型名常带 Pro/ 前缀' },
    { name: '硅基流动国际站', url: 'https://api.siliconflow.com/v1', hint: '国际站 .com/v1，与国内站账号不通用' },
    { name: 'DeepSeek官方', url: 'https://api.deepseek.com/v1', hint: '官方 base 不带 v1，酒馆填 /v1 兼容写法' },
    { name: 'NVIDIA NIM', url: 'https://integrate.api.nvidia.com/v1', hint: 'NVIDIA 官方目录 integrate.api.nvidia.com/v1，key 以 nvapi- 开头' },
    { name: 'AMD Token Lab', url: 'https://api.tokenlab.amd.com/v1', hint: 'AMD AI Developer Program 的 Token Lab' },
];
const GROUP_TEMPLATES = ['RPM1', 'RPM2', 'RPM3', 'RPM5', '公益站', '官方', '备用', '新鲜鸡蛋'];

function escHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getMonth()+1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function healthBadge(config) {
    const h = config.health;
    if (!h || !h.status) return '';
    const map = { alive: ['🟢 活', '#2e7d32'], dead: ['🔴 死链', '#c62828'], unknown: ['🟡 未知', '#ef6c00'] };
    const [label, color] = map[h.status] || map.unknown;
    return `<span class="api-config-health" style="color:${color}">${label}${h.checkedAt ? ' ' + fmtTime(h.checkedAt) : ''}${h.detail ? ' ' + escHtml(h.detail) : ''}</span>`;
}

// 多模型：一站可存多个首选模型，逗号/换行/分号分隔，去重保序
function parseModels(value) {
    const raw = Array.isArray(value) ? value.join('\n') : String(value ?? '');
    return [...new Set(raw.split(/[,，;；\n]+/).map(x => x.trim()).filter(Boolean))];
}
function getConfigModels(config) {
    const models = parseModels(config?.models?.length ? config.models : config?.model);
    return models;
}

// 多 key：同地址多 key（群友鸡蛋），每 key 备注来源/类型/冷却
const KEY_TYPES = ['自有', '周限', '月限', '一次性', '日限'];
function getConfigKeys(config) {
    if (Array.isArray(config?.keys) && config.keys.length) return config.keys;
    if (config?.key) return [{ value: config.key, type: '自有' }];
    return [];
}
function keyTail(v) { const t = String(v || ''); return t.length <= 4 ? t : '…' + t.slice(-4); }
function cooldownInfo(entry) {
    if (!entry?.cooldownStartAt) return null;
    const hours = Number(entry.cooldownHours) || 0;
    const end = entry.cooldownStartAt + hours * 3600e3;
    const remainMs = end - Date.now();
    return { end, remainMs, expired: remainMs <= 0 };
}
function fmtRemain(ms) {
    if (ms <= 0) return '已到期';
    const totalMin = Math.ceil(ms / 60e3);
    const h = Math.floor(totalMin / 60), m = totalMin % 60;
    if (h >= 24) return `${Math.floor(h/24)}天${h%24}小时`;
    return h ? `${h}小时${m}分` : `${m}分`;
}
// 从报错文本解析冷却：Retry-After秒 / retry in Xh Ym / X小时 / 重置时间
function parseCooldownHours(text) {
    const t = String(text || '');
    let m;
    if ((m = t.match(/retry[-_ ]?after["']?\s*[:=]\s*(\d+)/i))) return Math.max(0.01, Number(m[1]) / 3600);
    if ((m = t.match(/retry in\s*(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+(?:\.\d+)?)\s*m)?/i)) && (m[1] || m[2]))
        return Number(m[1] || 0) + Number(m[2] || 0) / 60;
    if ((m = t.match(/(\d+(?:\.\d+)?)\s*(?:hours?|小时)/i))) return Number(m[1]);
    if ((m = t.match(/(\d+(?:\.\d+)?)\s*(?:minutes?|分钟|分(?!钟))/i))) return Number(m[1]) / 60;
    if ((m = t.match(/(?:retry|try again)[^0-9]{0,12}(\d+(?:\.\d+)?)\s*(?:seconds?|秒|s\b)/i))) return Number(m[1]) / 3600;
    if ((m = t.match(/(?:reset|重置|恢复|冷却到|until)[^0-9]{0,12}(\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2})?)/i))) {
        const d = new Date(m[1].replace(/\//g, '-').replace(' ', 'T'));
        if (!isNaN(d)) return Math.max(0.01, (d - Date.now()) / 3600e3);
    }
    if ((m = t.match(/(?:reset|重置|恢复)[^0-9]{0,8}(\d{1,2}):(\d{2})/i))) {
        const d = new Date(); d.setHours(Number(m[1]), Number(m[2]), 0, 0);
        if (d <= new Date()) d.setDate(d.getDate() + 1);
        return (d - Date.now()) / 3600e3;
    }
    return null;
}
function startCooldown(entry, hours) {
    entry.cooldownHours = Math.round(hours * 100) / 100;
    entry.cooldownStartAt = Date.now();
}

// 一次性 key（fixed.14）：次日12点自动失效那类。标记+失效时间存 key 条目上，
// 渲染时算剩余（非常驻无定时器）；临期<=6小时标橙、已失效标红，失效后应用先警告。
function isDisposableKey(entry) { return !!(entry && (entry.disposable || entry.type === '一次性')); }
function defaultDisposableExpiry(now = Date.now()) {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    d.setHours(12, 0, 0, 0);
    return d.getTime();
}
function disposableInfo(entry) {
    if (!isDisposableKey(entry)) return null;
    const expiresAt = Number(entry.expiresAt) || 0;
    if (!expiresAt) return { expiresAt: 0, remainMs: null, expired: false, soon: false, unset: true };
    const remainMs = expiresAt - Date.now();
    return { expiresAt, remainMs, expired: remainMs <= 0, soon: remainMs > 0 && remainMs <= 6 * 3600e3, unset: false };
}
function disposableBadge(entry) {
    const info = disposableInfo(entry);
    if (!info) return '';
    if (info.unset) return '<span class="acm-disp acm-disp-unset" title="一次性key未设失效时间，编辑里可补">⏳一次性·未设失效</span>';
    if (info.expired) return `<span class="acm-disp acm-disp-expired">⏳一次性已失效（${fmtTime(info.expiresAt)}）·该换key</span>`;
    return `<span class="acm-disp${info.soon ? ' acm-disp-soon' : ''}">⏳一次性 剩${fmtRemain(info.remainMs)}（${fmtTime(info.expiresAt)}失效）</span>`;
}
function toLocalInputValue(ts) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 获取模型后暂存的全量列表（不进配置，只有收藏的进）
// 按当前 URL 隔离：清单只属于拉取它的那个站点/配置，换 URL/编辑别站自动清，换站不串模型清单；同 URL 多 key 视为同站
let fetchedModels = [];
let fetchedModelsForUrl = '';
function normalizeStationUrl(u) { return String(u || '').trim().replace(/\/+$/, '').toLowerCase(); }
function clearFetchedModels() {
    fetchedModels = [];
    fetchedModelsForUrl = '';
    $('#api-config-model-picker').hide();
    $('#api-config-model-list').empty();
    $('#api-config-model-search').val('');
}

// fixed.9 模型列表自动分组（不是收藏/Pin）：按模型名标识分段插分隔条，滑长列表好定位。
// 标识大小写不敏感、防误伤边界：3.6/3.8 前后不能是数字（13.6、3.65 不算），
// 4he/4hy/4a/4c 前不能是字母数字、后不能是字母数字（x4abc、4abc 不算）；4-he/4_hy、4helium/4hydrogen 也认。
const MODEL_GROUPS = [
    { label: '3.6', re: /(^|[^0-9])3[.\-_]6(?![0-9])/i },
    { label: '3.8', re: /(^|[^0-9])3[.\-_]8(?![0-9])/i },
    { label: '4he', re: /(^|[^a-z0-9])4[-_]?he(?:lium)?(?![a-z0-9])/i },
    { label: '4hy', re: /(^|[^a-z0-9])4[-_]?hy(?:drogen)?(?![a-z0-9])/i },
    { label: '4a', re: /(^|[^a-z0-9])4a(?![a-z0-9])/i },
    { label: '4c', re: /(^|[^a-z0-9])4c(?![a-z0-9])/i },
];
function modelGroupLabel(model) {
    const hit = MODEL_GROUPS.find(g => g.re.test(String(model || '')));
    return hit ? hit.label : '其他';
}
// 模型家族（大小写不敏感，词界/分隔符防误伤；DS 只认独立 ds 段）
const MODEL_FAMILIES = [
    { label: 'Gemini', re: /(^|[^a-z])gemini(?![a-z])/i },
    { label: 'GPT', re: /(^|[^a-z])(chatgpt|gpt)(?![a-z])/i },
    { label: 'Claude', re: /(^|[^a-z])claude(?![a-z])/i },
    { label: 'DS', re: /deepseek|(^|[-_/])ds(?=[-_/0-9]|$)/i },
    { label: 'Kimi', re: /(^|[^a-z])(kimi|moonshot)(?![a-z])/i },
    { label: 'GLM', re: /(^|[^a-z])glm(?![a-z])/i },
    { label: 'Qwen', re: /(^|[^a-z])qwen(?![a-z])/i },
    { label: 'Grok', re: /(^|[^a-z])grok(?![a-z])/i },
    { label: 'Llama', re: /(^|[^a-z])llama(?![a-z])/i },
    { label: 'Mistral', re: /(^|[^a-z])(mistral|mixtral)(?![a-z])/i },
    { label: 'MiniMax', re: /(^|[^a-z])minimax(?![a-z])/i },
    { label: 'Step', re: /(^|[^a-z])step(?=[-_/0-9]|$)/i },
    { label: 'ERNIE', re: /(^|[^a-z])ernie(?![a-z])/i },
    { label: 'Hunyuan', re: /(^|[^a-z])hunyuan(?![a-z])/i },
    { label: 'Doubao', re: /(^|[^a-z])doubao(?![a-z])/i },
    { label: 'Gemma', re: /(^|[^a-z])gemma(?![a-z])/i },
    { label: 'Phi', re: /(^|[^a-z])phi(?=[-_/0-9]|$)/i },
    { label: 'Yi', re: /(^|[-_/])yi(?=[-_/0-9]|$)/i },
    { label: 'Baichuan', re: /(^|[^a-z])baichuan(?![a-z])/i },
    { label: 'InternLM', re: /(^|[^a-z])internlm(?![a-z])/i },
    { label: 'Command', re: /(^|[^a-z])(command|cohere)(?![a-z])/i },
    { label: '其他', re: null },
];
function modelFamilyLabel(model) {
    const hit = MODEL_FAMILIES.find(f => f.re && f.re.test(String(model || '')));
    return hit ? hit.label : '其他';
}
// 前缀兜底：已知家族认不到时，xxx/model 取前缀段、[TAG]model 取标签当家族名（如 [NV]xxx、foo/bar）；都没有归「其他」
function modelPrefixLabel(model) {
    const m = String(model || '').trim();
    const bracket = m.match(/^\[([^\]]{1,24})\]/);
    if (bracket) return bracket[1].trim();
    const slash = m.indexOf('/');
    if (slash > 0 && slash <= 24) return m.slice(0, slash).replace(/^\[|\]$/g, '').trim();
    return '';
}

function renderModelPicker() {
    const kw = ($('#api-config-model-search').val() || '').trim().toLowerCase();
    const pinned = parseModels($('#api-config-model').val());
    const all = fetchedModels.filter(m => !kw || m.toLowerCase().includes(kw));
    const list = all.slice(0, 300); // 长列表封顶渲染，搜关键词缩小范围，不一次铺几千行卡死手机
    const box = $('#api-config-model-list');
    if (!list.length) { box.html('<small>没有匹配的模型</small>'); return; }
    const rowHtml = m => {
        const isPinned = pinned.includes(m);
        // 模型名右边 ☆/★ 收藏切换：★=收藏（进配置卡片，可在卡片一键切换应用，只换模型不换URL/key）
        return `<div class="api-config-model-row"><span class="api-config-model-row-name">${escHtml(m)}</span><button class="menu_button api-config-model-pin${isPinned ? ' pinned' : ''}" data-model="${escHtml(m)}" title="${isPinned ? '取消收藏' : '收藏到本配置，卡片上可一键切换'}">${isPinned ? '★ 已收藏' : '☆ 收藏'}</button></div>`;
    };
    // 分段：★已收藏最前（只出现一次）；其余按家族分段，Gemini 家族内再按标识分子组；
    // 识别不到家族归「其他」放最后。搜索过滤后无结果的段/子组不渲染分隔条。
    const sep = (label, n, sub) => `<div class="acm-model-sep${sub ? ' acm-model-subsep' : ''}">--- ${escHtml(label)} ---<span class="acm-model-sep-count">${n}</span></div>`;
    let html = '';
    const pinnedList = list.filter(m => pinned.includes(m));
    if (pinnedList.length) html += sep('★ 已收藏', pinnedList.length) + pinnedList.map(rowHtml).join('');
    const rest = list.filter(m => !pinned.includes(m));
    for (const fam of MODEL_FAMILIES.filter(f => f.label !== '其他')) {
        const items = rest.filter(m => modelFamilyLabel(m) === fam.label);
        if (!items.length) continue;
        html += sep(fam.label, items.length);
        if (fam.label === 'Gemini') {
            for (const g of [...MODEL_GROUPS.map(x => x.label), '其他']) {
                const sub = items.filter(m => modelGroupLabel(m) === g);
                if (sub.length) html += sep(`Gemini · ${g}`, sub.length, true) + sub.map(rowHtml).join('');
            }
        } else {
            html += items.map(rowHtml).join('');
        }
    }
    const unknown = rest.filter(m => modelFamilyLabel(m) === '其他');
    const prefixLabels = [...new Set(unknown.map(modelPrefixLabel).filter(Boolean))];
    for (const label of prefixLabels) {
        const items = unknown.filter(m => modelPrefixLabel(m) === label);
        if (items.length) html += sep(label, items.length) + items.map(rowHtml).join('');
    }
    const others = unknown.filter(m => !modelPrefixLabel(m));
    if (others.length) html += sep('其他', others.length) + others.map(rowHtml).join('');
    if (all.length > list.length) html += `<small>共 ${all.length} 个，只显示前 ${list.length} 个，搜索关键词缩小范围</small>`;
    box.html(html);
}

// 编辑状态
let editingIndex = -1;
let editingIdentity = '';
let acmRefreshTimer = null; // 热更拆卸时清掉，防双跑

async function findExistingSecretIdByValue(key, value) {
    const secrets = Array.isArray(secret_state?.[key]) ? secret_state[key] : [];

    for (const secret of secrets) {
        if (!secret?.id) continue;
        if (typeof secret.value === 'string' && secret.value === value) {
            return secret.id;
        }
    }

    // If secret values are masked, trying to read every entry would be very slow.
    // Only attempt server-side reads if we can read at least one secret value.
    // 508 条 secrets 时逐条 findSecret 是几百个请求：先按掩码尾号筛候选，只查同尾号的几条
    const tail = String(value).slice(-4);
    const candidates = secrets.filter(x => x?.id && String(x.value || '').slice(-4) === tail);
    if (!candidates.length) return null;
    const probeValue = await findSecret(key, candidates[0].id);
    if (!probeValue) return null;
    const values = await Promise.all(candidates.map(async x => [x.id, await findSecret(key, x.id)]));
    const hit = values.find(([, v]) => v && v === value);
    return hit ? hit[0] : null;
}

async function ensureSecretActive(key, value, label) {
    if (!value) return null;

    if (!secret_state || Object.keys(secret_state).length === 0) {
        await readSecretState();
    }

    const existingId = await findExistingSecretIdByValue(key, value);
    if (existingId) {
        if (rotateSecret) {
            await rotateSecret(key, existingId);
        }
        return existingId;
    }

    return await writeSecret(key, value, label);
}

function normalizeSource(source) {
    if (source === CHAT_COMPLETION_SOURCES.MAKERSUITE) return CHAT_COMPLETION_SOURCES.MAKERSUITE;
    return CHAT_COMPLETION_SOURCES.CUSTOM;
}

function getSourceLabel(source) {
    const normalized = normalizeSource(source);
    if (normalized !== source && source) {
        return `Unsupported (${source})`;
    }
    return SOURCE_LABELS[normalized] || SOURCE_LABELS[CHAT_COMPLETION_SOURCES.CUSTOM];
}

function getModelSelectSelector(source) {
    return SOURCE_MODEL_SELECTORS[normalizeSource(source)] || SOURCE_MODEL_SELECTORS[CHAT_COMPLETION_SOURCES.CUSTOM];
}

function setChatCompletionSource(source) {
    const normalized = normalizeSource(source);
    $('#chat_completion_source').val(normalized).trigger('change');
    if (typeof oai_settings !== 'undefined') {
        oai_settings.chat_completion_source = normalized;
    }
}

function setReverseProxyFields(reverseProxy, proxyPassword) {
    if (reverseProxy !== undefined) {
        $('#openai_reverse_proxy').val(reverseProxy ?? '').trigger('input');
        if (typeof oai_settings !== 'undefined') {
            oai_settings.reverse_proxy = reverseProxy ?? '';
        }
    }

    if (proxyPassword !== undefined) {
        $('#openai_proxy_password').val(proxyPassword ?? '').trigger('input');
        if (typeof oai_settings !== 'undefined') {
            oai_settings.proxy_password = proxyPassword ?? '';
        }
    }
}

async function setSourceSecretIfProvided(source, configName, value, config, keyEntry) {
    const normalized = normalizeSource(source);
    const secretKey = SOURCE_SECRET_KEYS[normalized];
    if (!secretKey || !value) return;

    const label = `ACM: ${configName || getSourceLabel(normalized)}`;

    if (!secret_state || Object.keys(secret_state).length === 0) {
        await readSecretState();
    }

    const knownId = keyEntry?.secretId ||
        (config?.secretIds && typeof config.secretIds === 'object' && config.secretIds[secretKey] && config.key === value && config.secretIds[secretKey]) ||
        (normalized === CHAT_COMPLETION_SOURCES.CUSTOM ? config?.secretId : null);

    const secrets = Array.isArray(secret_state?.[secretKey]) ? secret_state[secretKey] : [];
    const hasKnownSecret = knownId ? secrets.some(s => s?.id === knownId) : false;

    if (hasKnownSecret) {
        if (rotateSecret) {
            await rotateSecret(secretKey, knownId);
        }
        return;
    }

    const id = await ensureSecretActive(secretKey, value, label);
    if (!id) return;

    if (keyEntry) keyEntry.secretId = id;
    if (!config.secretIds || typeof config.secretIds !== 'object') {
        config.secretIds = {};
    }
    config.secretIds[secretKey] = id;
}

// 初始化扩展设置
function initSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = defaultSettings;
    }
    
    // 确保configs数组存在
    if (!extension_settings[MODULE_NAME].configs) {
        extension_settings[MODULE_NAME].configs = [];
    }

    // 确保collapsedGroups对象存在
    if (!extension_settings[MODULE_NAME].collapsedGroups) {
        extension_settings[MODULE_NAME].collapsedGroups = {};
    }
    if (typeof extension_settings[MODULE_NAME].clipboardStash !== 'string') {
        extension_settings[MODULE_NAME].clipboardStash = '';
    }
    if (!Array.isArray(extension_settings[MODULE_NAME].groupSnapshots)) {
        extension_settings[MODULE_NAME].groupSnapshots = [];
    }

    // 兼容旧配置结构
    for (const config of extension_settings[MODULE_NAME].configs) {
        if (!config || typeof config !== 'object') continue;

        if (!config.source) {
            config.source = CHAT_COMPLETION_SOURCES.CUSTOM;
        }

        if (config.source === CHAT_COMPLETION_SOURCES.CUSTOM) {
            if (config.customUrl === undefined && typeof config.url === 'string') {
                config.customUrl = config.url;
            }
            if (typeof config.customUrl === 'string') {
                config.url = config.customUrl;
            }
        }

        if (config.secretId && (!config.secretIds || typeof config.secretIds !== 'object')) {
            config.secretIds = { [SECRET_KEYS.CUSTOM]: config.secretId };
        }

        // 多 key 迁移：旧单 key 转 keys 数组
        if (!Array.isArray(config.keys) || !config.keys.length) {
            config.keys = config.key ? [{ value: config.key, type: '自有' }] : [];
        }
        // 多模型迁移：旧单 model 转 models 数组，model 保留首个兼容旧版
        const models = getConfigModels(config);
        if (models.length) {
            config.models = models;
            config.model = models[0];
        }
    }
}

// 获取当前API配置
async function getCurrentApiConfig() {
    const url = $('#custom_api_url_text').val() || '';
    // 从secrets系统获取密钥
    const key = secret_state[SECRET_KEYS.CUSTOM] ? await findSecret(SECRET_KEYS.CUSTOM) : '';
    return { url, key };
}

// 应用配置到表单
let acmApplying = false;
async function applyConfig(config, modelOverride, keyIndexOverride) {
    if (acmApplying) { toastr.warning('正在应用上一配置，稍等一下', 'API配置管理器'); return; }
    acmApplying = true;
    try {
        // 一次性 key 已失效：应用前先警告，取消就不应用（临期只提醒不拦）
        {
            const warnKeys = getConfigKeys(config);
            const warnIdx = (keyIndexOverride != null && warnKeys[keyIndexOverride]) ? keyIndexOverride
                : (warnKeys[config.activeKeyIndex] ? config.activeKeyIndex : 0);
            const info = disposableInfo(warnKeys[warnIdx]);
            if (info?.expired) {
                if (!confirm(`「${config.name}」这个 key 是一次性key，已于 ${fmtTime(info.expiresAt)} 失效。\n\n确定 = 仍应用（大概率报错）\n取消 = 不应用，先点「填新key」换新key`)) return;
            } else if (info?.soon) {
                toastr.warning(`「${config.name}」一次性key临期：剩${fmtRemain(info.remainMs)}，${fmtTime(info.expiresAt)}失效，记得换key`, 'API配置管理器', { timeOut: 10000 });
            }
        }
        if (!$('#api_button_openai').length || !$('#chat_completion_source').length) {
            throw new Error('未找到API连接界面元素，请在OpenAI/Chat Completions设置页使用此扩展');
        }

        const rawSource = typeof config?.source === 'string' ? config.source : CHAT_COMPLETION_SOURCES.CUSTOM;
        if (rawSource && ![CHAT_COMPLETION_SOURCES.CUSTOM, CHAT_COMPLETION_SOURCES.MAKERSUITE].includes(rawSource)) {
            toastr.error(`该配置的来源“${rawSource}”已不再受此扩展支持，请编辑配置并改为Custom/Google AI Studio`, 'API配置管理器');
            return;
        }

        const source = normalizeSource(rawSource);
        setChatCompletionSource(source);

        if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
            const customUrl = (typeof config.customUrl === 'string' ? config.customUrl : config.url) || '';
            $('#custom_api_url_text').val(customUrl).trigger('input');
            if (typeof oai_settings !== 'undefined') {
                oai_settings.custom_url = customUrl;
            }
        } else if (source === CHAT_COMPLETION_SOURCES.MAKERSUITE) {
            setReverseProxyFields(config.reverseProxy, config.proxyPassword);
        }

        // 多 key：选定 key 应用，url 不变只换 key
        const keys = getConfigKeys(config);
        const keyIdx = (keyIndexOverride != null && keys[keyIndexOverride]) ? keyIndexOverride
            : (keys[config.activeKeyIndex] ? config.activeKeyIndex : 0);
        const keyEntry = keys[keyIdx];
        if (keyEntry) { config.keys = keys; config.activeKeyIndex = keyIdx; config.key = keyEntry.value; }
        await setSourceSecretIfProvided(source, config.name, keyEntry ? keyEntry.value : config.key, config, keyEntry);
        extension_settings[MODULE_NAME].activeConfig = { name: config.name, url: config.customUrl || config.url || '', keyTail: keyEntry ? keyTail(keyEntry.value) : '', at: Date.now() };

        config.lastUsedAt = Date.now();
        // RPM 联动：应用时把建议重试间隔写入 PVP 可读位置
        const rpm = parseRpm(config);
        if (rpm) {
            const ms = suggestedRetryMs(rpm);
            const result = writePvpRetryMs(ms, rpm, config.name);
            if (result.written) toastr.info(`PVP重试间隔已写入 ${ms}ms（${rpm}RPM，${result.path}）`, 'API配置管理器');
            else toastr.info(`PVP重试间隔 ${ms}ms 已写通用键 acm-pvp-retry-ms / window.__ACM_PVP_RETRY_MS__，PVP侧需读该键${result.candidates > 1 ? '（找到多个疑似PVP设置，未敢乱写）' : '（未找到PVP设置键）'}`, 'API配置管理器');
        }
        saveSettingsDebounced();
        renderConfigList();

        const models = getConfigModels(config);
        const chosenModel = (modelOverride && models.includes(modelOverride)) ? modelOverride : (modelOverride || models[0] || '');
        if (chosenModel) {
            config.model = chosenModel;
            config.models = models.length ? models : [chosenModel];
            saveSettingsDebounced();
        }

        // 显示应用成功消息
        toastr.success(`正在连接到: ${config.name}（${getSourceLabel(source)}）${chosenModel ? ' · ' + chosenModel : ''}`, 'API配置管理器');

        // 如果有指定模型，先尝试设置（连接完成后会再次尝试自动选中）
        if (chosenModel) {
            setPreferredModel(chosenModel, config.name, source);
        }

        // 自动重新连接
        $('#api_button_openai').trigger('click');
        // 应用后自动检测 key 活否（不阻塞连接）；同配置 5 分钟内不重复检测，省 RPM 不撞墙
        if (Date.now() - (config.health?.checkedAt || 0) < 5 * 60e3) { /* 近期已检测，跳过 */ }
        else checkConfigHealth(extension_settings[MODULE_NAME].configs.indexOf(config), keyEntry?.value, keyEntry).then(h => {
            if (h?.status === 'alive') toastr.success(`key ${keyEntry ? keyTail(keyEntry.value) : ''} 检测活`, 'API配置管理器');
            else if (h?.status === 'dead') toastr.warning(`key 检测疑似死链${h.detail ? '：' + h.detail : ''}`, 'API配置管理器');
        }).catch(() => {});

        // 监听连接状态变化，连接成功后立即设置模型
        if (chosenModel) {
            waitForConnectionAndSetModel(chosenModel, config.name, source);
        }

    } catch (error) {
        console.error('应用配置时出错:', error);
        toastr.error(`应用配置失败: ${error.message}`, 'API配置管理器');
    } finally { acmApplying = false; }
}

// 智能等待连接并设置模型
function waitForConnectionAndSetModel(modelName, configName, source) {
    let attempts = 0;
    const maxAttempts = 50; // 200ms一次，最多10秒

    const checkConnection = () => {
        attempts++;

        // 检查是否已连接（通过检查模型下拉列表是否有选项）
        const modelSelect = $(getModelSelectSelector(source));
        const hasModels = modelSelect.find('option').length > 1; // 除了默认选项外还有其他选项

        if (hasModels) {
            // 连接成功，设置模型
            setPreferredModel(modelName, configName, source);
            return;
        }

        if (attempts < maxAttempts) {
            // 继续等待
            setTimeout(checkConnection, 200);
        } else {
            // 超时，但仍然尝试设置模型
            setPreferredModel(modelName, configName, source);
        }
    };

    // 开始检查
    checkConnection();
}

// 设置首选模型
function setPreferredModel(modelName, configName, source) {
    try {
        const normalized = normalizeSource(source);

        // 更新oai_settings
        if (typeof oai_settings !== 'undefined') {
            const settingKey = SOURCE_MODEL_SETTING_KEYS[normalized];
            if (settingKey) {
                oai_settings[settingKey] = modelName;
            }
        }

        if (normalized === CHAT_COMPLETION_SOURCES.CUSTOM) {
            $('#custom_model_id').val(modelName).trigger('input');
        }

        // 检查下拉列表中是否有该模型
        const modelSelect = $(getModelSelectSelector(normalized));
        if (!modelSelect.length) {
            toastr.info(`已设置首选模型: ${modelName}（未找到模型下拉框，连接后可用）`, 'API配置管理器');
            saveSettingsDebounced();
            return;
        }

        const modelOption = modelSelect.find('option').filter((_, el) => el.value === modelName);

        if (modelOption.length > 0) {
            // 模型在下拉列表中，选择它
            modelSelect.val(modelName).trigger('change');
            toastr.success(`已自动选择模型: ${modelName}`, 'API配置管理器');
        } else {
            // 模型不在下拉列表中：允许手动输入的来源（尤其是Custom）可以临时注入选项以便生效
            if (modelSelect.is('select')) {
                modelSelect.append(new Option(modelName, modelName));
                modelSelect.val(modelName).trigger('change');
                toastr.success(`已设置模型: ${modelName}（手动添加）`, 'API配置管理器');
            } else {
                toastr.info(`已设置首选模型: ${modelName}（模型将在连接后可用）`, 'API配置管理器');
            }
        }

        // 保存设置
        saveSettingsDebounced();

    } catch (error) {
        console.error('设置模型时出错:', error);
        toastr.warning(`无法自动设置模型 ${modelName}，请手动选择`, 'API配置管理器');
    }
}

// 获取可用模型列表
async function fetchAvailableModels() {
    const source = normalizeSource($('#api-config-source').val());

    const customUrl = $('#api-config-url').val().trim();
    const apiKey = ($('.acm-key-value').first().val() || '').trim();
    const reverseProxy = $('#api-config-reverse-proxy').val().trim();
    const proxyPassword = $('#api-config-proxy-password').val().trim();

    if (source === CHAT_COMPLETION_SOURCES.CUSTOM && !customUrl) {
        toastr.error('请先输入Custom API URL', 'API配置管理器');
        return;
    }

    const button = $('#api-config-fetch-models');
    const originalText = button.text();
    button.text('获取中...').prop('disabled', true);

    try {
        // 直连填的 url+key 拉模型，不写酒馆 secrets、不激活，避免 key/url 错位污染当前配置
        let modelsUrl, headers = {};
        if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
            const base = customUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
            modelsUrl = base.endsWith('/models') ? base : `${base}/models`;
            if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        } else if (reverseProxy) {
            const base = reverseProxy.replace(/\/+$/, '');
            modelsUrl = `${base}/v1/models`;
            const token = proxyPassword || apiKey;
            if (token) headers['Authorization'] = `Bearer ${token}`;
        } else if (apiKey) {
            modelsUrl = 'https://generativelanguage.googleapis.com/v1beta/models';
            headers['x-goog-api-key'] = apiKey;
        } else {
            throw new Error('请先填密钥，或保存并应用后在酒馆里拉模型');
        }

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 15000);
        let response;
        try { response = await fetch(modelsUrl, { method: 'GET', headers, cache: 'no-cache', signal: ctrl.signal }); }
        catch (e) { throw new Error(e.name === 'AbortError' ? '拉模型超时（15秒），站没响应' : e.message); }
        finally { clearTimeout(timer); }

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}（直连失败可能是对方不支持跨域，可保存并应用后在酒馆连接页拉模型）`);
        }

        const data = await response.json();

        if (data.error) {
            throw new Error('API连接失败，请检查URL和密钥是否正确');
        }

        const rawList = Array.isArray(data.data) ? data.data
            : Array.isArray(data.models) ? data.models.map(m => ({ id: String(m.name || m.id || '').replace(/^models\//, '') })).filter(m => m.id)
            : null;
        if (rawList) {
            data.data = rawList;
            // 按模型ID排序，渲染可搜索 + pin 的列表（只 pin 的进配置、显示在卡片）
            const models = [...new Map(data.data.filter(m => m && m.id != null).map(m => [String(m.id), { id: String(m.id) }])).values()]
                .sort((a, b) => a.id.localeCompare(b.id));
            fetchedModels = models.map(m => m.id);
            fetchedModelsForUrl = normalizeStationUrl(source === CHAT_COMPLETION_SOURCES.CUSTOM ? customUrl : (reverseProxy || 'makersuite'));
            $('#api-config-model-search').val('');
            renderModelPicker();
            $('#api-config-model-picker').show();
            toastr.success(`已获取到 ${models.length} 个可用模型，已按家族分段，点 ☆ 收藏到本配置`, 'API配置管理器');
        } else {
            throw new Error('API返回的数据格式不正确');
        }

    } catch (error) {
        console.error('获取模型列表失败:', error);
        toastr.error(`获取模型列表失败: ${error.message}`, 'API配置管理器');
    } finally {
        button.text(originalText).prop('disabled', false);
    }
}

function mergeKeyState(config, previousConfig) {
    const prev = getConfigKeys(previousConfig || {});
    for (const k of (config.keys || [])) {
        const old = prev.find(x => x.value === k.value);
        if (old) { k.secretId = old.secretId; k.cooldownStartAt = old.cooldownStartAt; if (!k.cooldownHours) k.cooldownHours = old.cooldownHours; if (k.disposable == null && old.disposable != null) k.disposable = old.disposable; if (!k.expiresAt && old.expiresAt) k.expiresAt = old.expiresAt; }
    }
    config.activeKeyIndex = previousConfig?.activeKeyIndex;
}
function keyRowHtml(k = {}) {
    const typeOpts = KEY_TYPES.map(t => `<option value="${t}"${k.type === t ? ' selected' : ''}>${t}</option>`).join('');
    const disp = isDisposableKey(k);
    const expiryVal = disp ? toLocalInputValue(Number(k.expiresAt) || defaultDisposableExpiry()) : '';
    return `<div class="acm-key-row">
        <input type="password" class="text_pole acm-key-value" placeholder="API密钥" value="${escHtml(k.value || '')}">
        <input type="text" class="text_pole acm-key-source" placeholder="来源/群友ID" value="${escHtml(k.source || '')}">
        <select class="text_pole acm-key-type">${typeOpts}</select>
        <input type="number" class="text_pole acm-key-cooldown" placeholder="冷却小时" min="0" step="0.5" value="${k.cooldownHours ?? ''}">
        <button class="menu_button acm-key-del" title="删此key">✕</button>
        <label class="acm-key-disp-label" title="次日12点自动失效那类key，勾上默认失效时间=次日12:00，可改"><input type="checkbox" class="acm-key-disposable"${disp ? ' checked' : ''}> 一次性key</label>
        <input type="datetime-local" class="text_pole acm-key-expires" title="失效时间（默认次日12:00）" value="${expiryVal}"${disp ? '' : ' disabled'}>
    </div>`;
}
function renderKeyRows(keys) {
    const list = (keys && keys.length) ? keys : [{}];
    $('#api-config-keys').html(list.map(keyRowHtml).join(''));
}
function collectFormKeys() {
    const out = [];
    $('#api-config-keys .acm-key-row').each(function() {
        const value = $(this).find('.acm-key-value').val().trim();
        if (!value) return;
        const type = $(this).find('.acm-key-type').val();
        const disposable = $(this).find('.acm-key-disposable').prop('checked') || type === '一次性';
        let expiresAt;
        if (disposable) {
            const raw = $(this).find('.acm-key-expires').val();
            const parsed = raw ? new Date(raw).getTime() : NaN;
            expiresAt = Number.isFinite(parsed) && parsed > 0 ? parsed : defaultDisposableExpiry();
        }
        out.push({
            value,
            source: $(this).find('.acm-key-source').val().trim() || undefined,
            type,
            cooldownHours: parseFloat($(this).find('.acm-key-cooldown').val()) || undefined,
            disposable: disposable || undefined,
            expiresAt,
        });
    });
    return out;
}

// 保存新配置（从用户输入）
async function saveNewConfig() {
    const name = $('#api-config-name').val().trim();
    const group = $('#api-config-group').val().trim();
    const source = normalizeSource($('#api-config-source').val());

    const customUrl = $('#api-config-url').val().trim();
    const formKeys = collectFormKeys();
    const key = formKeys[0]?.value || '';
    const reverseProxy = $('#api-config-reverse-proxy').val().trim();
    const proxyPassword = $('#api-config-proxy-password').val().trim();
    const models = parseModels($('#api-config-model').val());
    const model = models[0] || '';
    const note = $('#api-config-note').val().trim();
    const rpmTag = $('#api-config-rpm').val().trim();
    const favorite = $('#api-config-favorite').prop('checked');

    if (!name) {
        toastr.error('请输入配置名称', 'API配置管理器');
        return;
    }

    if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
        if (!customUrl && !key) {
            toastr.error('Custom配置请至少输入URL或密钥', 'API配置管理器');
            return;
        }
    } else if (source === CHAT_COMPLETION_SOURCES.MAKERSUITE) {
        if (!reverseProxy && !key) {
            toastr.info('未填写反代URL和密钥：将使用酒馆已保存的Google AI Studio密钥（如已配置）', 'API配置管理器');
        }
    }

    const config = {
        name: name,
        group: group || undefined,
        source: source,
        url: source === CHAT_COMPLETION_SOURCES.CUSTOM ? customUrl : undefined,
        customUrl: source === CHAT_COMPLETION_SOURCES.CUSTOM ? customUrl : undefined,
        key: key,
        reverseProxy: source === CHAT_COMPLETION_SOURCES.MAKERSUITE ? reverseProxy : undefined,
        proxyPassword: source === CHAT_COMPLETION_SOURCES.MAKERSUITE ? proxyPassword : undefined,
        model: model || undefined,
        models: models.length ? models : undefined,
        keys: formKeys.length ? formKeys : undefined,
        note: note || undefined,
        rpmTag: rpmTag || undefined,
        favorite: favorite || undefined,
        secretId: undefined,
        secretIds: undefined,
    };

    // 同地址已存在：提示合并为该配置的新 key，或仍新建（重分组只改名合并，不动配置内容）
    if (editingIndex < 0 && source === CHAT_COMPLETION_SOURCES.CUSTOM && customUrl) {
        const norm = u => String(u || '').trim().replace(/\/+$/, '').toLowerCase();
        const dup = extension_settings[MODULE_NAME].configs.find(c => c.name !== name && norm(c.customUrl || c.url) === norm(customUrl));
        if (dup && formKeys.length) {
            const merge = confirm(`这个地址已有配置「${dup.name}」（分组：${dup.group || '未分组'}）。\n\n确定 = 把填的 key 合并进该配置（多 key）\n取消 = 仍新建一条配置`);
            if (merge) {
                dup.keys = getConfigKeys(dup);
                let added = 0;
                for (const k of formKeys) if (!dup.keys.some(x => x.value === k.value)) { dup.keys.push(k); added++; }
                if (!dup.key && dup.keys[0]) dup.key = dup.keys[0].value;
                saveSettingsDebounced();
                renderKeyRows([]); $('#api-config-name').val(''); $('#api-config-url').val('');
                refreshGroupOptions(); renderConfigList();
                toastr.success(added ? `已合并 ${added} 个 key 到「${dup.name}」` : `key 已存在于「${dup.name}」，未重复添加`, 'API配置管理器');
                if ($('#api-config-apply-after-save').prop('checked')) await applyConfig(dup, null, dup.keys.length - 1);
                return;
            }
        }
    }

    if (editingIndex >= 0) {
        const editingNow = extension_settings[MODULE_NAME].configs[editingIndex];
        if (!editingNow || configIdentity(editingNow) !== editingIdentity) {
            toastr.error('编辑期间配置列表变了（增删过），为防覆盖错配置已取消保存，请重新点编辑', 'API配置管理器', { timeOut: 12000 });
            editingIndex = -1; editingIdentity = '';
            $('#api-config-save').text('保存配置'); $('#api-config-cancel').hide();
            renderConfigList();
            return;
        }
        // 更新现有配置（编辑模式）
        const previousConfig = extension_settings[MODULE_NAME].configs[editingIndex];
        const secretKey = SOURCE_SECRET_KEYS[source];
        const prevSource = normalizeSource(previousConfig?.source);
        const prevSecretId =
            (previousConfig?.secretIds && typeof previousConfig.secretIds === 'object' && secretKey ? previousConfig.secretIds[secretKey] : null) ||
            (source === CHAT_COMPLETION_SOURCES.CUSTOM ? previousConfig?.secretId : null);

        if (prevSecretId && previousConfig?.key === config.key && prevSource === source) {
            config.secretId = previousConfig.secretId;
            config.secretIds = previousConfig.secretIds;
        }
        config.lastUsedAt = previousConfig?.lastUsedAt;
        config.health = previousConfig?.health;
        mergeKeyState(config, previousConfig);

        extension_settings[MODULE_NAME].configs[editingIndex] = config;
        toastr.success(`已更新配置: ${name}`, 'API配置管理器');
        editingIndex = -1; editingIdentity = ''; // 重置编辑状态
        $('#api-config-save').text('保存配置'); // 重置按钮文本
        $('#api-config-cancel').hide(); // 隐藏取消按钮
    } else {
        // 检查是否已存在同名配置
        const existingIndex = extension_settings[MODULE_NAME].configs.findIndex(c => c.name === name);

        if (existingIndex >= 0) {
            if (!confirm(`已有同名配置「${name}」，保存将覆盖它（URL/key/模型全换）。确定覆盖？`)) return;
            // 更新现有配置
            const previousConfig = extension_settings[MODULE_NAME].configs[existingIndex];
            const secretKey = SOURCE_SECRET_KEYS[source];
            const prevSource = normalizeSource(previousConfig?.source);
            const prevSecretId =
                (previousConfig?.secretIds && typeof previousConfig.secretIds === 'object' && secretKey ? previousConfig.secretIds[secretKey] : null) ||
                (source === CHAT_COMPLETION_SOURCES.CUSTOM ? previousConfig?.secretId : null);

            if (prevSecretId && previousConfig?.key === config.key && prevSource === source) {
                config.secretId = previousConfig.secretId;
                config.secretIds = previousConfig.secretIds;
            }
            config.lastUsedAt = previousConfig?.lastUsedAt;
            config.health = previousConfig?.health;
            mergeKeyState(config, previousConfig);

            extension_settings[MODULE_NAME].configs[existingIndex] = config;
            toastr.success(`已更新配置: ${name}`, 'API配置管理器');
        } else {
            // 添加新配置
            extension_settings[MODULE_NAME].configs.push(config);
            toastr.success(`已保存配置: ${name}`, 'API配置管理器');
        }
    }

    saveSettingsDebounced();
    const applyAfterSave = $('#api-config-apply-after-save').prop('checked');
    $('#api-config-name').val('');
    $('#api-config-group').val('');
    $('#api-config-url').val('');
    renderKeyRows([]);
    $('#api-config-reverse-proxy').val('');
    $('#api-config-proxy-password').val('');
    $('#api-config-model').val('');
    $('#api-config-note').val('');
    $('#api-config-rpm').val('');
    $('#api-config-favorite').prop('checked', false);
    $('#api-config-model-picker').hide();
    updateFormBySource($('#api-config-source').val());
    renderKeyRows([]);
    refreshGroupOptions();
    renderConfigList();
    if (applyAfterSave) {
        await applyConfig(config);
    }
}

function updateFormBySource(sourceValue) {
    const source = normalizeSource(sourceValue);

    const $customUrl = $('#api-config-url');
    const $apiKey = $('#api-config-keys, #api-config-add-key');
    const $reverseProxy = $('#api-config-reverse-proxy');
    const $proxyPassword = $('#api-config-proxy-password');
    const $fetchModels = $('#api-config-fetch-models');
    const $hint = $('#api-config-source-hint');

    if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
        $customUrl.show().attr('placeholder', 'Custom API URL (例如: https://api.openai.com/v1)');
        $apiKey.show();
        $reverseProxy.hide();
        $proxyPassword.hide();
        $fetchModels.prop('disabled', false);
        $hint.text('Custom：使用OpenAI兼容接口（可用于反代OpenAI兼容服务）。');
    } else if (source === CHAT_COMPLETION_SOURCES.MAKERSUITE) {
        $customUrl.hide();
        $apiKey.show();
        $reverseProxy.show().attr('placeholder', '反代服务器URL (可选；留空使用默认)');
        $proxyPassword.show().attr('placeholder', '反代密码/Key (可选；反代需要时填写)');
        $fetchModels.prop('disabled', false);
        $hint.text('Google AI Studio：支持直接Key或使用反代（reverse_proxy + proxy_password）。');
    }
}

// 检查更新：GitHub Contents API 读远程 manifest（无 CDN 缓存延迟，猫窝卡带同款）
async function checkForUpdates() {
    const urls = [
        'https://api.github.com/repos/nekomuse97/api-config-manager-fixed/contents/manifest.json',
        'https://raw.githubusercontent.com/nekomuse97/api-config-manager-fixed/main/manifest.json',
    ];
    let lastErr = null;
    for (const url of urls) {
        try {
            const response = await fetch(`${url}?t=${Date.now()}`, {
                cache: 'no-store',
                headers: url.includes('api.github.com') ? { Accept: 'application/vnd.github.raw+json' } : {},
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const remoteManifest = await response.json();
            const currentVersion = EXTENSION_INFO.version;
            const remoteVersion = remoteManifest.version;
            return {
                hasUpdate: compareVersions(remoteVersion, currentVersion) > 0,
                currentVersion,
                remoteVersion,
            };
        } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('检查更新失败');
}

// 版本比较：1.3.1-fixed.4 这类后缀按数字段比
function compareVersions(version1, version2) {
    const parse = v => String(v).split(/[^0-9]+/).filter(Boolean).map(Number);
    const v1parts = parse(version1);
    const v2parts = parse(version2);
    for (let i = 0; i < Math.max(v1parts.length, v2parts.length); i++) {
        const v1part = v1parts[i] || 0;
        const v2part = v2parts[i] || 0;
        if (v1part > v2part) return 1;
        if (v1part < v2part) return -1;
    }
    return 0;
}

// 自更新：只更新本扩展（服务端 git pull 本目录），不走 Update all
async function updateExtension(targetVersion) {
    const button = $('#api-config-update');
    const originalHtml = button.html();
    button.html('<i class="fa-solid fa-spinner fa-spin"></i> 更新中...').prop('disabled', true);

    try {
        const { folderName, isGlobal } = await resolveSelfExtension();
        const response = await fetch('/api/extensions/update', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ extensionName: folderName, global: isGlobal }),
        });

        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`${response.status} ${errorText || response.statusText}`);
        }

        const result = await response.json();
        // fixed.10：服务端 git 说已最新、但远程 manifest 版本更高 = 扩展目录 git 与远程脱节，
        // 不能报已是最新，明示重装路径（卸载时不清数据，配置保留）。
        let remoteVersion = targetVersion || null;
        if (!remoteVersion) {
            try { remoteVersion = (await checkForUpdates()).remoteVersion; } catch (e) { /* 查不到不阻塞 */ }
        }
        if (result.isUpToDate && remoteVersion && compareVersions(remoteVersion, EXTENSION_INFO.version) > 0) {
            const msg = `远程已有 v${remoteVersion}（当前 v${EXTENSION_INFO.version}），但服务端 git 判定已最新、拉不到新版（扩展目录与远程脱节）。\n\n重装路径：扩展页卸载本插件（不要清数据，配置会保留）→ 安装扩展填 ${EXTENSION_INFO.repository} → 刷新页面。`;
            toastr.warning(`远程 v${remoteVersion} 拉不到，需重装本插件（不清数据）`, 'API配置管理器', { timeOut: 15000 });
            alert(msg);
        } else if (result.isUpToDate) {
            toastr.info(`已是最新版本 v${EXTENSION_INFO.version}`, 'API配置管理器');
        } else {
            if (remoteVersion) { try { localStorage.setItem('acm-pending-update-version', remoteVersion); } catch (e) {} }
            toastr.success(`已更新到 ${result.shortCommitHash || '新版'}，刷新页面生效`, 'API配置管理器');
            if (confirm('本插件已更新完成，是否立即刷新页面生效？')) {
                location.reload();
            }
        }
    } catch (error) {
        console.error('自更新失败:', error);
        toastr.error(`更新失败: ${error.message}（global 扩展需管理员权限时也会这样）`, 'API配置管理器');
    } finally {
        button.html(originalHtml).prop('disabled', false);
    }
}

// 检查扩展版本状态（fixed.10 双查）：远程 manifest 版本号优先，服务端 git 状态只作补充。
// 云酒馆扩展目录 git 与远程脱节时 isUpToDate=true 会误判已最新，绝不许它短路 manifest 检查。
async function checkExtensionStatus() {
    const { folderName, isGlobal } = await resolveSelfExtension();
    let gitResult = null, manifestInfo = null, manifestError = null;
    try {
        const response = await fetch('/api/extensions/version', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ extensionName: folderName, global: isGlobal }),
        });
        if (response.ok) gitResult = await response.json();
    } catch (error) {
        console.warn('服务端 git 版本检查失败，继续查远程 manifest', error);
    }
    try {
        manifestInfo = await checkForUpdates();
    } catch (error) {
        manifestError = error;
        console.warn('远程 manifest 版本检查失败', error);
    }
    const currentVersion = EXTENSION_INFO.version;
    const remoteVersion = manifestInfo?.remoteVersion || null;
    // 远程版本号更高必报有更新，哪怕 git 说已最新
    if (remoteVersion && compareVersions(remoteVersion, currentVersion) > 0) {
        return { hasUpdate: true, currentVersion, remoteVersion, gitUpToDate: gitResult?.isUpToDate === true, remoteUrl: gitResult?.remoteUrl };
    }
    if (gitResult && typeof gitResult.isUpToDate === 'boolean' && !gitResult.isUpToDate) {
        return { hasUpdate: true, currentVersion, remoteVersion, remoteUrl: gitResult.remoteUrl };
    }
    if (!manifestInfo && !gitResult) throw manifestError || new Error('检查更新失败');
    // manifest 没查到时不能断言已是最新，标 unverified 让界面明说
    return { hasUpdate: false, currentVersion, remoteVersion, unverified: !manifestInfo, remoteUrl: gitResult?.remoteUrl };
}

// 检查并提示更新
async function checkAndPromptUpdate() {
    try {
        const updateInfo = await checkExtensionStatus();

        if (updateInfo.hasUpdate) {
            const message = `发现新版本可用\n\n是否立即更新？`;

            if (confirm(message)) {
                await updateExtension(updateInfo.remoteVersion);
            } else {
                // 显示更新按钮高亮提示
                $('#api-config-update').addClass('update-available');
                toastr.info('新版本可用，点击更新按钮进行更新', 'API配置管理器');
            }
        }
    } catch (error) {
        console.warn('检查更新失败，将跳过自动更新检查');
    }
}

// 删除配置
async function deleteConfig(index) {
    const config = extension_settings[MODULE_NAME].configs[index];
    if (!config) return;
    if (confirm(`确定要删除配置 "${config.name}" 吗？删前自动快照，可在 key 快照恢复。`)) {
        if (!(await createKeySnapshot(`删配置「${config.name}」前自动快照`))) {
            toastr.error('快照没存上（本地存储满），已取消删除，先导出/清除旧快照', 'API配置管理器');
            return;
        }
        extension_settings[MODULE_NAME].configs.splice(index, 1);
        saveSettingsDebounced();
        renderConfigList();
        toastr.success(`已删除配置: ${config.name}`, 'API配置管理器');
    }
}


// 刷新分组下拉：已有分组名 + 模板
function refreshGroupOptions() {
    const dl = $('#api-config-group-list');
    if (!dl.length) return;
    const counts = {};
    for (const c of extension_settings[MODULE_NAME].configs) {
        if (c.group) counts[c.group] = (counts[c.group] || 0) + 1;
    }
    const existing = Object.keys(counts);
    const all = [...new Set([...existing, ...GROUP_TEMPLATES])];
    dl.html(all.map(g => `<option value="${escHtml(g)}"></option>`).join(''));
    // 页面2分组 chips：已有组带条数，模板组标「模板」；点选填回表单并跳页面1
    $('#acm-group-chips').html(all.map(g =>
        `<button type="button" class="menu_button acm-group-chip" data-group="${escHtml(g)}">${escHtml(g)}<span class="acm-chip-count">${counts[g] ? counts[g] + '条' : '模板'}</span></button>`
    ).join(''));
    syncCurrentGroupLabel();
}

// 站点检测：直连 /models，不写 secrets
async function checkConfigHealth(index, keyOverride, keyEntry, opts = {}) {
    const config = extension_settings[MODULE_NAME].configs[index];
    if (!config) return;
    const source = normalizeSource(config.source);
    let modelsUrl, headers = {};
    if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
        const base = String(config.customUrl || config.url || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
        if (!base) { config.health = { status: 'unknown', checkedAt: Date.now(), detail: '无URL' }; }
        else {
            modelsUrl = base.endsWith('/models') ? base : `${base}/models`;
            const hk = keyOverride || getConfigKeys(config)[config.activeKeyIndex || 0]?.value || config.key;
            if (hk) headers['Authorization'] = `Bearer ${hk}`;
        }
    } else if (config.reverseProxy) {
        modelsUrl = `${String(config.reverseProxy).replace(/\/+$/, '')}/v1/models`;
        const token = config.proxyPassword || config.key;
        if (token) headers['Authorization'] = `Bearer ${token}`;
    } else if (config.key) {
        modelsUrl = 'https://generativelanguage.googleapis.com/v1beta/models';
        headers['x-goog-api-key'] = config.key;
    } else {
        config.health = { status: 'unknown', checkedAt: Date.now(), detail: '无URL/key' };
    }
    if (modelsUrl) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        try {
            const resp = await fetch(modelsUrl, { method: 'GET', headers, cache: 'no-cache', signal: ctrl.signal });
            if (resp.ok) config.health = { status: 'alive', checkedAt: Date.now() };
            else {
                let bodyText = '';
                try { bodyText = await resp.text(); } catch (e) {}
                const retryAfter = resp.headers.get('retry-after');
                const hours = parseCooldownHours((retryAfter ? `Retry-After: ${retryAfter} ` : '') + bodyText);
                if (hours && keyEntry) { startCooldown(keyEntry, hours); toastr.warning(`已从报错解析冷却 ${fmtRemain(hours * 3600e3)}，倒计时开始`, 'API配置管理器'); }
                if (resp.status === 401 || resp.status === 403 || resp.status === 429) config.health = { status: 'unknown', checkedAt: Date.now(), detail: `HTTP ${resp.status}${hours ? ' 冷却' + fmtRemain(hours * 3600e3) : ' 密钥/权限'}` };
                else config.health = { status: 'dead', checkedAt: Date.now(), detail: `HTTP ${resp.status}` };
            }
        } catch (e) {
            // 超时判死；TypeError 多为跨域拦截，判未知不误杀
            config.health = e.name === 'AbortError'
                ? { status: 'dead', checkedAt: Date.now(), detail: '超时' }
                : { status: 'unknown', checkedAt: Date.now(), detail: '跨域/网络' };
        } finally { clearTimeout(timer); }
    }
    saveSettingsDebounced();
    if (!opts.skipRender) renderConfigList();
    return config.health;
}

async function checkAllHealth() {
    const btn = $('#api-config-check-all');
    btn.prop('disabled', true).text('检测中...');
    try {
        const total = extension_settings[MODULE_NAME].configs.length;
        let done = 0, next = 0;
        const worker = async () => {
            while (next < total) {
                const i = next++;
                await checkConfigHealth(i, null, null, { skipRender: true });
                btn.text(`检测中 ${++done}/${total}...`);
            }
        };
        await Promise.all(Array.from({ length: Math.min(4, total || 1) }, worker)); // 并发4，不串行等几分钟也不打爆站
        renderConfigList();
        toastr.success(`全部检测完成（${total} 条）`, 'API配置管理器');
    } finally {
        btn.prop('disabled', false).text('检测全部站点');
    }
}

// 剪切板提取 url / key
function extractFromStash(text) {
    const urls = [...new Set((text.match(/https?:\/\/[^\s<>"'）】」』]+/g) || [])
        .map(u => u.replace(/[，。；、,.!?]+$/, '')))];
    const keys = new Set();
    // sk- 整串含斜杠，到空格/中文/引号断
    for (const m of text.matchAll(/sk-[A-Za-z0-9][A-Za-z0-9\/_.\-]*/g)) keys.add(m[0].replace(/[\/.\-]+$/, ''));
    // key: xxx / 密钥 xxx 形式
    for (const m of text.matchAll(/(?:key|密钥|token)\s*[:：=]\s*([A-Za-z0-9][A-Za-z0-9\/_.\-]{7,})/gi)) keys.add(m[1].replace(/[\/.\-]+$/, ''));
    // 纯长串（排除已在 url 里的）
    for (const m of text.matchAll(/[A-Za-z0-9_\-]{24,}/g)) {
        if (!urls.some(u => u.includes(m[0]))) keys.add(m[0]);
    }
    return { urls, keys: [...keys] };
}

function renderStashExtract() {
    const text = $('#api-config-stash').val() || '';
    const { urls, keys } = extractFromStash(text);
    const box = $('#api-config-stash-result');
    if (!urls.length && !keys.length) {
        box.html('<small>没认出 url/key，人工加码的在上面框里手动选字，再点下面两个填入按钮。</small>');
        return;
    }
    let html = '';
    urls.forEach(u => { html += `<div class="api-config-stash-row"><span class="api-config-stash-val">${escHtml(u)}</span><button class="menu_button api-config-stash-fill" data-target="#api-config-url" data-val="${escHtml(u)}">填URL</button></div>`; });
    const configs = extension_settings[MODULE_NAME].configs || [];
    const ordered = configs.map((c, i) => ({ c, i })).sort((a, b) => (b.c.favorite ? 1 : 0) - (a.c.favorite ? 1 : 0));
    const channelOptions = ordered.map(({ c, i }) => `<option value="${i}">${c.favorite ? '★ ' : ''}${escHtml(c.name)}</option>`).join('');
    keys.forEach(k => {
        html += `<div class="api-config-stash-row"><span class="api-config-stash-val">key …${escHtml(k.slice(-4))}（${k.length}字符，不显示明文）</span><button class="menu_button api-config-stash-fill" data-target="key" data-val="${escHtml(k)}">填Key</button></div>`;
        if (ordered.length) {
            html += `<div class="api-config-stash-row acm-stash-channel-row"><span class="api-config-stash-val">识别 key 直接填入渠道（收藏优先，顶掉旧key并应用）：</span><select class="text_pole acm-stash-channel">${channelOptions}</select><button class="menu_button acm-stash-key-to-channel" data-val="${escHtml(k)}">填入该渠道</button></div>`;
        }
    });
    box.html(html);
}


let acmPvpFoundCache = null; // renderConfigList 一轮只查一次，不每卡扫 localStorage
function buildConfigItem(config, index) {
    const active = extension_settings[MODULE_NAME].activeConfig;
    const isActive = active && active.name === config.name
        && (!active.url || normalizeStationUrl(active.url) === normalizeStationUrl(config.customUrl || config.url || ''));
    const keys = getConfigKeys(config);
    const keyRows = keys.length ? `<div class="acm-card-keys">${keys.map((k, ki) => {
        const cd = cooldownInfo(k);
        const cdHtml = cd ? (cd.expired
            ? `<span class="acm-cd-expired">⏰ 冷却到期可蹬</span>`
            : `<span class="acm-cd-running">冷却剩余 ${fmtRemain(cd.remainMs)}（${fmtTime(cd.end)}）</span>`) : '';
        const dispInfo = disposableInfo(k);
        return `<div class="acm-card-key${cd?.expired ? ' expired' : ''}${dispInfo?.expired ? ' disp-expired' : dispInfo?.soon ? ' disp-soon' : ''}${isActive && config.activeKeyIndex === ki ? ' active-key' : ''}">
            <span class="acm-key-tail">${escHtml(keyTail(k.value))}</span>
            ${k.source ? `<span class="acm-key-src">${escHtml(k.source)}</span>` : ''}
            <span class="acm-key-type-tag">${escHtml(k.type || '自有')}</span>${k.dead ? '<span class="acm-key-dead">已失效</span>' : ''}${disposableBadge(k)}${cdHtml}
            <button class="menu_button acm-apply-key" data-index="${index}" data-key-index="${ki}">用此key</button>
            <button class="menu_button acm-mark-cooldown" data-index="${index}" data-key-index="${ki}">撞墙冷却</button>
            ${k.cooldownStartAt ? `<button class="menu_button acm-clear-cooldown" data-index="${index}" data-key-index="${ki}">清冷却</button>` : ''}
        </div>`;
    }).join('')}</div>` : '';
    const sourceLabel = getSourceLabel(config.source);
    const models = getConfigModels(config);
    // 收藏模型一键切换：点哪个换哪个，只换模型不换 URL/key/站（applyConfig 同配置重应用）
    const modelButtons = models.length
        ? `<div class="api-config-model-btns">${models.map(m => `<button class="menu_button api-config-apply-model${isActive && config.model === m ? ' acm-model-current' : ''}" data-index="${index}" data-model="${escHtml(m)}" title="切换到此收藏模型（只换模型，url+key 不变）">${isActive && config.model === m ? '★ 生效中 · ' : '☆ '}${escHtml(m)}</button>`).join('')}</div>`
        : '';
    return $(`
        <div class="api-config-item${isActive ? ' acm-active' : ''}">
            <div class="api-config-info">
                <div class="api-config-name">
                    ${config.favorite ? '★ ' : ''}${escHtml(config.name)}
                    <span class="api-config-source-tag">${escHtml(sourceLabel)}</span>
                    ${healthBadge(config)}${isActive ? '<span class="acm-active-badge">当前生效</span>' : ''}
                </div>
                ${config.note ? `<div class="api-config-note">${escHtml(config.note)}</div>` : ''}
                ${models.length ? `<div class="api-config-model">${models.length > 1 ? '模型: ' : '首选模型: '}${escHtml(models.join(' / '))}</div>` : '<div class="api-config-no-model">未设置模型</div>'}
                ${modelButtons}
                ${(() => {
                    const rpm = parseRpm(config);
                    if (!rpm) return '';
                    const ms = suggestedRetryMs(rpm);
                    const pvpFound = acmPvpFoundCache === null ? (acmPvpFoundCache = findPvpRetrySettings().length === 1) : acmPvpFoundCache;
                    return `<div class="acm-rpm-row"><span>${rpm}RPM · PVP重试间隔 <b>${ms}ms</b>（60000/${rpm} 加10%余量，应用本配置时自动写入）</span>
                        <button class="menu_button acm-write-retry-ms" data-ms="${ms}" data-rpm="${rpm}" title="立即写入PVP脚本重试延迟${pvpFound ? '（已找到PVP设置键）' : '（未找到PVP键，写通用键供PVP读）'}">写入PVP ${ms}ms</button></div>`;
                })()}
                ${keyRows}
                ${config.lastUsedAt ? `<div class="api-config-lastused">最近使用 ${fmtTime(config.lastUsedAt)}</div>` : ''}
            </div>
            <div class="api-config-actions">
                <button class="menu_button api-config-fav" data-index="${index}" title="收藏/取消收藏">${config.favorite ? '★' : '☆'}</button>
                <button class="menu_button api-config-check" data-index="${index}">检测</button>
                <button class="menu_button api-config-apply" data-index="${index}">应用</button>
                <button class="menu_button acm-replace-key" data-index="${index}" title="同站填新 key 直达，旧key直接顶掉">填新key</button>
                <button class="menu_button api-config-edit" data-index="${index}">编辑</button>
                <button class="menu_button api-config-delete" data-index="${index}">删除</button>
            </div>
        </div>
    `);
}

// ===== 分组快照：只存分组归属，恢复不动配置内容/key =====
function configIdentity(config) {
    return [config?.name || '', config?.customUrl || config?.url || config?.reverseProxy || ''].join('\u0000');
}
function createGroupSnapshot(label) {
    const settings = extension_settings[MODULE_NAME];
    if (!Array.isArray(settings.groupSnapshots)) settings.groupSnapshots = [];
    const now = Date.now();
    const snapshot = {
        id: `snap-${now}-${Math.random().toString(36).slice(2, 8)}`,
        name: (label || '').trim() || `分组快照 ${fmtTime(now)}`,
        at: now,
        // 只记每条配置属于哪个分组 + 分组折叠状态，不存 key/备注/模型等内容
        assignments: settings.configs.map(c => ({ name: c.name || '', url: c.customUrl || c.url || c.reverseProxy || '', group: c.group || '' })),
        collapsedGroups: { ...(settings.collapsedGroups || {}) },
    };
    settings.groupSnapshots.unshift(snapshot);
    if (settings.groupSnapshots.length > 50) settings.groupSnapshots.length = 50;
    saveSettingsDebounced();
    renderSnapshots();
    return snapshot;
}
function renderSnapshots() {
    const box = $('#api-config-snapshots');
    if (!box.length) return;
    const list = extension_settings[MODULE_NAME].groupSnapshots || [];
    if (!list.length) {
        box.html('<small class="acm-snap-empty">还没有分组快照。重分组前点「快照当前分组」，原始杂乱分组随时一键恢复。</small>');
        return;
    }
    box.html(list.map(s => `
        <div class="acm-snap-row">
            <span class="acm-snap-name">${escHtml(s.name)}</span>
            <span class="acm-snap-meta">${fmtTime(s.at)} · ${(s.assignments || []).length} 条</span>
            <button class="menu_button acm-snap-restore" data-id="${escHtml(s.id)}">恢复此分组</button>
            <button class="menu_button acm-snap-delete" data-id="${escHtml(s.id)}">删快照</button>
        </div>`).join(''));
}
function restoreGroupSnapshot(id) {
    const settings = extension_settings[MODULE_NAME];
    const snapshot = (settings.groupSnapshots || []).find(s => s.id === id);
    if (!snapshot) { toastr.warning('快照不存在', 'API配置管理器'); return; }
    if (!confirm(`恢复分组快照「${snapshot.name}」（${fmtTime(snapshot.at)}，${(snapshot.assignments || []).length} 条）？\n\n只还原分组归属，不动配置内容和 key。恢复前会自动再快照当前分组，可反悔。`)) return;
    createGroupSnapshot(`恢复「${snapshot.name}」前自动快照`);
    // 按 名称+地址 匹配，同名同址按顺序对位；对不上再按名称兜底
    const byIdentity = new Map(), byName = new Map();
    for (const a of (snapshot.assignments || [])) {
        const identity = [a.name || '', a.url || ''].join('\u0000');
        if (!byIdentity.has(identity)) byIdentity.set(identity, []);
        byIdentity.get(identity).push(a);
        if (!byName.has(a.name || '')) byName.set(a.name || '', []);
        byName.get(a.name || '').push(a);
    }
    let restored = 0, keptNew = 0;
    for (const config of settings.configs) {
        let assignment = byIdentity.get(configIdentity(config))?.shift();
        if (!assignment) {
            const queue = byName.get(config.name || '') || [];
            const idx = queue.findIndex(a => !(byIdentity.get([a.name || '', a.url || ''].join('\u0000')) || []).includes(a));
            if (idx >= 0) assignment = queue.splice(idx, 1)[0];
        }
        if (assignment) { config.group = assignment.group || undefined; restored++; }
        else keptNew++; // 快照后新建的配置保留现分组
    }
    if (snapshot.collapsedGroups && typeof snapshot.collapsedGroups === 'object') {
        settings.collapsedGroups = { ...snapshot.collapsedGroups };
    }
    saveSettingsDebounced(); refreshGroupOptions(); renderConfigList(); renderSnapshots();
    toastr.success(`已恢复分组：${restored} 条还原${keptNew ? `，${keptNew} 条快照后新建的保留现分组` : ''}，内容/key 未动`, 'API配置管理器');
}

// ===== 按地址自动归类建议：官方站按站名，公益按 RPM 保留，预览确认后执行 =====
const OFFICIAL_GROUP_RULES = [
    [/ark\.cn-beijing\.volces\.com\/api\/coding/i, '火山方舟 Coding Plan'],
    [/ark\.cn-beijing\.volces\.com\/api\/plan/i, '火山方舟 Agent Plan'],
    [/volces\.com/i, '火山方舟'],
    [/opencode\.ai\/zen\/go/i, 'OpenCode Go'],
    [/opencode\.ai/i, 'OpenCode Zen'],
    [/api\.siliconflow\.cn/i, '硅基流动国内站'],
    [/api\.siliconflow\.com/i, '硅基流动国际站'],
    [/api\.deepseek\.com/i, 'DeepSeek官方'],
    [/integrate\.api\.nvidia\.com/i, 'NVIDIA NIM'],
    [/api\.tokenlab\.amd\.com/i, 'AMD Token Lab'],
    [/generativelanguage\.googleapis\.com/i, 'Google AI Studio'],
    [/api\.openai\.com/i, 'OpenAI官方'],
    [/api\.anthropic\.com/i, 'Anthropic官方'],
    [/openrouter\.ai/i, 'OpenRouter'],
    [/api\.groq\.com/i, 'Groq官方'],
    [/api\.mistral\.ai/i, 'Mistral官方'],
    [/api\.x\.ai/i, 'xAI官方'],
    [/api\.together\.xyz/i, 'Together官方'],
    [/api\.fireworks\.ai/i, 'Fireworks官方'],
    [/api\.cerebras\.ai/i, 'Cerebras官方'],
    [/api\.sambanova\.ai/i, 'SambaNova官方'],
    [/api\.cohere\.(?:ai|com)/i, 'Cohere官方'],
    [/api\.perplexity\.ai/i, 'Perplexity官方'],
];
// RPM 标签字段优先，其次从分组/备注识别：3RPM / RPM3 / 3PRM(打错) / 每分钟3次
function parseRpm(config) {
    const tag = parseFloat(config?.rpmTag);
    if (tag > 0 && tag <= 1000) return tag;
    for (const text of [config?.rpmTag || '', config?.group || '', config?.note || '']) {
        let m = String(text).match(/(\d+(?:\.\d+)?)\s*(?:rpm|prm)\b/i)
            || String(text).match(/\b(?:rpm|prm)\s*[:：]?\s*(\d+(?:\.\d+)?)/i)
            || String(text).match(/每分钟\s*(\d+(?:\.\d+)?)\s*次/);
        if (m) {
            const rpm = parseFloat(m[1]);
            if (rpm > 0 && rpm <= 1000) return rpm;
        }
    }
    return null;
}
// 建议 PVP 重试间隔：60000/RPM，加 10% 余量，向上取整到 100ms
function suggestedRetryMs(rpm) {
    return Math.ceil((60000 / rpm) * 1.1 / 100) * 100;
}
function suggestGroupForConfig(config) {
    if (normalizeSource(config.source) === CHAT_COMPLETION_SOURCES.MAKERSUITE && !config.reverseProxy) {
        return { group: 'Google AI Studio', reason: '官方站按站名' };
    }
    const url = String(config.customUrl || config.url || config.reverseProxy || '');
    for (const [pattern, group] of OFFICIAL_GROUP_RULES) {
        if (pattern.test(url)) return { group, reason: '官方站按站名' };
    }
    const rpm = parseRpm(config);
    if (rpm) return { group: `${Number.isInteger(rpm) ? rpm : rpm}RPM`, reason: `公益按 RPM 保留（${rpm}RPM）` };
    return null; // 认不出的不动，不乱归类
}
function buildAutoClassifyPlan() {
    const plan = [];
    extension_settings[MODULE_NAME].configs.forEach((config, index) => {
        const suggestion = suggestGroupForConfig(config);
        if (!suggestion) return;
        const current = config.group || '未分组';
        if (current === suggestion.group) return;
        let host = '';
        try { host = new URL(config.customUrl || config.url || config.reverseProxy || '').host; } catch (e) { host = String(config.customUrl || config.url || '').slice(0, 40); }
        plan.push({ index, name: config.name, host, current, target: suggestion.group, reason: suggestion.reason });
    });
    return plan;
}
function renderAutoClassifyPreview() {
    const box = $('#api-config-autoclassify-preview');
    const plan = buildAutoClassifyPlan();
    if (!plan.length) {
        box.html('<div class="acm-preview-box"><small>没有可自动归类的：官方站已按站名、公益已按 RPM 分好，或地址认不出（不动）。</small></div>');
        return;
    }
    box.html(`<div class="acm-preview-box">
        <div class="acm-preview-title">自动归类预览（${plan.length} 条会变，勾选要执行的；执行前自动快照当前分组）</div>
        ${plan.map(p => `<label class="acm-preview-row">
            <input type="checkbox" class="acm-preview-check" data-index="${p.index}" data-group="${escHtml(p.target)}" checked>
            <span class="acm-preview-name">${escHtml(p.name)}</span>
            <span class="acm-preview-host">${escHtml(p.host)}</span>
            <span class="acm-preview-move">${escHtml(p.current)} → <b>${escHtml(p.target)}</b></span>
            <span class="acm-preview-reason">${escHtml(p.reason)}</span>
        </label>`).join('')}
        <div class="acm-action-row">
            <button id="api-config-autoclassify-all" class="menu_button">全选</button>
            <button id="api-config-autoclassify-none" class="menu_button">全不选</button>
            <button id="api-config-autoclassify-apply" class="menu_button">执行所选（先自动快照）</button>
            <button id="api-config-autoclassify-cancel" class="menu_button">取消</button>
        </div>
    </div>`);
}

// ===== RPM 联动 PVP：找断流重发脚本的重试延迟存储键，找到唯一候选才写入 =====
let pvpSettingCache = { at: 0, candidates: null };
function findPvpRetrySettings() {
    if (pvpSettingCache.candidates && Date.now() - pvpSettingCache.at < 10000) return pvpSettingCache.candidates;
    const delayKeys = ['retryDelay', 'retry_delay', 'retryDelayMs', 'retry_delay_ms', 'delayMs', 'retryInterval', 'retry_interval', '重试延迟', '延迟毫秒'];
    const companionKeys = ['maxRetry', 'maxRetries', 'max_retry', 'retryCount', 'minLength', 'minReplyLength', 'min_length', '最大重试', '最小回复长度'];
    const candidates = [];
    const scan = (obj, path, depth, sink) => {
        if (!obj || typeof obj !== 'object' || depth > 6 || candidates.length > 5) return;
        const keys = Object.keys(obj);
        for (const dk of delayKeys) {
            if (typeof obj[dk] === 'number' && obj[dk] >= 0 && obj[dk] <= 3600000) {
                const hasCompanion = companionKeys.some(ck => ck in obj);
                if (hasCompanion || /pvp|retry|重发|断流/i.test(path)) sink.push({ obj, key: dk, path: `${path}.${dk}`, value: obj[dk] });
            }
        }
        for (const k of keys) {
            if (k === 'configs' || k === 'keys' || k === 'secrets') continue;
            const v = obj[k];
            if (v && typeof v === 'object') scan(v, `${path}.${k}`, depth + 1, sink);
        }
    };
    // 只扫脚本类扩展设置，不全量翻设置
    try {
        for (const [name, value] of Object.entries(extension_settings || {})) {
            if (name === MODULE_NAME) continue;
            if (!/slash|runner|tavern|script|pvp|retry|断流|重发/i.test(name)) continue;
            const sink = [];
            scan(value, name, 0, sink);
            sink.forEach(c => candidates.push({ ...c, type: 'settings' }));
        }
    } catch (e) { /* 探测失败就只显示复制 */ }
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const storageKey = localStorage.key(i);
            if (!storageKey || storageKey.startsWith('acm-pvp') || !/slash|runner|tavern|script|pvp|retry|断流|重发/i.test(storageKey)) continue;
            const raw = localStorage.getItem(storageKey);
            if (!raw || raw.length > 300000) continue;
            let root;
            try { root = JSON.parse(raw); } catch (e) { continue; }
            const sink = [];
            scan(root, storageKey, 0, sink);
            sink.forEach(c => candidates.push({ ...c, type: 'localStorage', storageKey, root }));
        }
    } catch (e) { /* 同上 */ }
    pvpSettingCache = { at: Date.now(), candidates };
    return candidates;
}
// 把建议间隔写到 PVP 可读位置：window 全局 + localStorage 通用键 + 找到的 PVP 设置键
function writePvpRetryMs(ms, rpm, configName) {
    const payload = { retryDelayMs: ms, rpm: rpm || null, configName: configName || '', at: Date.now() };
    try {
        window.__ACM_PVP_RETRY_MS__ = ms;
        window.ACM_PVP = payload;
    } catch (e) { /* ignore */ }
    try {
        localStorage.setItem('acm-pvp-retry-ms', String(ms));
        localStorage.setItem('acm-pvp-retry', JSON.stringify(payload));
    } catch (e) { /* ignore */ }
    pvpSettingCache = { at: 0, candidates: null };
    const candidates = findPvpRetrySettings();
    if (candidates.length === 1) {
        const c = candidates[0];
        c.obj[c.key] = ms;
        if (c.type === 'localStorage') {
            try { localStorage.setItem(c.storageKey, JSON.stringify(c.root)); } catch (e) { return { written: false, generic: true, candidates: candidates.length }; }
        } else {
            saveSettingsDebounced();
        }
        return { written: true, generic: true, path: c.path, candidates: 1 };
    }
    return { written: false, generic: true, candidates: candidates.length };
}

// 渲染配置列表


// ===== key 快照：换key/去重/批量删除前自动存（本地浏览器，含配置内key明文，敏感别外发）=====
const KEY_SNAPSHOT_STORE = 'acm-key-snapshots';
function loadKeySnapshots() {
    try { return JSON.parse(localStorage.getItem(KEY_SNAPSHOT_STORE) || '[]'); } catch (e) { return []; }
}
async function createKeySnapshot(op) {
    try { await readSecretState(); } catch (e) {}
    const snap = {
        id: `ksnap-${Date.now()}`,
        at: Date.now(),
        op,
        configs: JSON.parse(JSON.stringify(extension_settings[MODULE_NAME].configs || [])),
        // 酒馆 secrets 明文默认不暴露，这里存名称/掩码清单；allowKeysExposure 开时才是明文可原样恢复
        secrets: JSON.parse(JSON.stringify(secret_state || {})),
    };
    const list = loadKeySnapshots();
    list.unshift(snap);
    let savedOk = false;
    for (const keep of [10, 5, 3, 1]) { // 存储满就少留几份，至少保住刚这份
        try { localStorage.setItem(KEY_SNAPSHOT_STORE, JSON.stringify(list.slice(0, keep))); savedOk = true; break; } catch (e) { /* 继续减份重试 */ }
    }
    if (!savedOk) console.warn('key快照保存失败：本地存储满');
    renderKeySnapshots();
    return savedOk ? snap : null;
}
function renderKeySnapshots() {
    const box = $('#acm-key-snapshots');
    if (!box.length) return;
    const list = loadKeySnapshots();
    if (!list.length) { box.html('<small class="acm-snap-empty">还没有 key 快照。换key/去重/删除前会自动生成整页备份。</small>'); return; }
    const byDate = {};
    for (const snap of list) {
        const d = new Date(snap.at);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        (byDate[key] ||= []).push(snap);
    }
    box.html(Object.entries(byDate).map(([date, snaps]) => `
        <div class="acm-dup-head"><b>--- ${escHtml(date)} ---</b></div>
        ${snaps.map(snap => `
        <div class="acm-snap-row">
            <span class="acm-snap-name">${escHtml(snap.op)}</span>
            <span class="acm-snap-meta">${fmtTime(snap.at)} · 配置 ${(snap.configs || []).length} 条</span>
            <button class="menu_button acm-key-snap-export" data-id="${escHtml(snap.id)}">设密码导出</button>
            <button class="menu_button acm-key-snap-restore" data-id="${escHtml(snap.id)}">恢复</button>
        </div>`).join('')}`).join(''));
}
// 导出加密：WebCrypto PBKDF2(SHA-256,15万轮)+AES-GCM，纯前端，密码不保存不上传
const b64encode = buf => { // 分块编码，大快照不爆栈
    const bytes = new Uint8Array(buf); let out = '';
    for (let i = 0; i < bytes.length; i += 32768) out += btoa(String.fromCharCode(...bytes.subarray(i, i + 32768)));
    return out;
};
const b64decode = str => Uint8Array.from(atob(str), c => c.charCodeAt(0));
async function deriveBackupKey(password, salt) {
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' },
        material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encryptBackup(snap, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveBackupKey(password, salt);
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(snap)));
    return { acmEncryptedBackup: 1, kdf: 'PBKDF2-SHA256-150000', cipher: 'AES-GCM-256', salt: b64encode(salt), iv: b64encode(iv), data: b64encode(cipher) };
}
async function decryptBackup(payload, password) {
    const key = await deriveBackupKey(password, b64decode(payload.salt));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(payload.iv) }, key, b64decode(payload.data));
    return JSON.parse(new TextDecoder().decode(plain));
}
async function exportKeySnapshot(id) {
    const snap = loadKeySnapshots().find(x => x.id === id);
    if (!snap) return;
    const password = prompt('给备份文件设密码（导出加密，云酒馆防泄露；密码不保存不上传，忘了打不开）：', '');
    if (!password) { toastr.warning('没设密码，已取消导出（明文不导出）', 'API配置管理器'); return; }
    const again = prompt('再输一次密码确认：', '');
    if (again !== password) { toastr.error('两次密码不一致，已取消导出', 'API配置管理器'); return; }
    const payload = await encryptBackup(snap, password);
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `acm-key-backup-encrypted-${new Date(snap.at).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toastr.success('已导出加密备份，恢复时输密码解密', 'API配置管理器');
}
async function importEncryptedBackup(file) {
    let payload;
    try { payload = JSON.parse(await file.text()); } catch (e) { toastr.error('备份文件不是有效 JSON', 'API配置管理器'); return; }
    if (!payload?.acmEncryptedBackup) { toastr.error('不是本插件的加密备份文件', 'API配置管理器'); return; }
    const password = prompt('输备份密码解密恢复：', '');
    if (!password) return;
    let snap;
    try { snap = await decryptBackup(payload, password); }
    catch (e) { toastr.error('密码不对或文件损坏，解不开', 'API配置管理器'); return; }
    // 解密成功走同一恢复路径：先存入本地快照列表再恢复（恢复前自动快照当前）
    snap.id = `ksnap-import-${Date.now()}`; // 防与已有快照 id 撞车恢复错份
    const list = loadKeySnapshots();
    list.unshift(snap);
    try { localStorage.setItem(KEY_SNAPSHOT_STORE, JSON.stringify(list.slice(0, 10))); } catch (e) {}
    renderKeySnapshots();
    await restoreKeySnapshot(snap.id);
}
async function restoreKeySnapshot(id) {
    const snap = loadKeySnapshots().find(x => x.id === id);
    if (!snap) return;
    if (!confirm(`恢复 key 快照「${snap.op}」（${fmtTime(snap.at)}）？\n配置列表将回到快照时 ${(snap.configs || []).length} 条（恢复前会自动再快照当前状态）。`)) return;
    await createKeySnapshot('恢复前自动快照');
    extension_settings[MODULE_NAME].configs = JSON.parse(JSON.stringify(snap.configs || []));
    saveSettingsDebounced();
    // secrets：快照里有明文且现已不存在的条目补写回（掩码条目酒馆不暴露明文，无法原样补，只恢复配置内key）
    let restoredSecrets = 0;
    try {
        await readSecretState();
        for (const [secretKey, entries] of Object.entries(snap.secrets || {})) {
            if (!Array.isArray(entries)) continue;
            const nowIds = new Set((secret_state[secretKey] || []).map(e => e.id));
            for (const e of entries) {
                const v = String(e.value || '');
                if (!nowIds.has(e.id) && v && !v.includes('•') && !v.includes('*')) {
                    await writeSecret(secretKey, v, e.label);
                    restoredSecrets++;
                }
            }
        }
    } catch (e) { console.warn('恢复secrets失败', e); }
    refreshGroupOptions();
    renderConfigList();
    toastr.success(`已恢复快照：配置 ${(snap.configs || []).length} 条${restoredSecrets ? `，补回 secrets ${restoredSecrets} 条` : ''}`, 'API配置管理器');
}

// ===== 重复 key 检测：扫酒馆 secrets 条目，只显示名称/尾号掩码，不露明文 =====
// 值比对用酒馆给的掩码（尾号可见）：同名同掩码判完全重复；同尾号不同完整值理论上可能误判，删前确认里会提醒
let dupScanEntries = [];
async function scanDuplicateKeys() {
    await readSecretState();
    dupScanEntries = [];
    for (const [secretKey, entries] of Object.entries(secret_state || {})) {
        if (!Array.isArray(entries)) continue;
        for (const e of entries) {
            dupScanEntries.push({ secretKey, id: e.id, label: e.label || '(无名)', masked: String(e.value || ''), active: !!e.active });
        }
    }
    const byLabel = {}, byMasked = {}, byBoth = {};
    for (const e of dupScanEntries) {
        (byLabel[e.label] ||= []).push(e);
        if (e.masked) (byMasked[e.masked] ||= []).push(e);
        (byBoth[e.label + '\u0000' + e.masked] ||= []).push(e);
    }
    const exact = Object.values(byBoth).filter(g => g.length > 1);
    const sameNameDiff = Object.values(byLabel).filter(g => new Set(g.map(x => x.masked)).size > 1);
    const sameValueDiff = Object.values(byMasked).filter(g => new Set(g.map(x => x.label)).size > 1);
    return { total: dupScanEntries.length, exact, sameNameDiff, sameValueDiff };
}
// fixed.12 合并显示：名称+尾号相同的副本并成一行「名称 尾号 ×N 条」，不再逐条铺几百行。
// 每组合并行一个勾选：勾 = 删该组多余副本、留一条（优先留当前生效的）；只有一条的合并行无多余副本，勾选禁用。
let dupMergedExtras = {}; // mergeId -> [{secretKey, id}] 该组要删的多余副本
let dupMergeSeq = 0;
function dupMergedRow(entries, preselect) {
    const keep = entries.find(e => e.active) || entries[0];
    const extras = entries.filter(e => e !== keep);
    const mergeId = 'm' + (++dupMergeSeq);
    dupMergedExtras[mergeId] = extras.map(e => ({ secretKey: e.secretKey, id: e.id }));
    const srcs = [...new Set(entries.map(e => e.secretKey.replace('api_key_', '')))].join('/');
    return `<label class="acm-dup-row${extras.length ? '' : ' acm-dup-row-single'}">
        <input type="checkbox" class="acm-dup-check" data-merge-id="${mergeId}"${preselect && extras.length ? ' checked' : ''}${extras.length ? '' : ' disabled'}>
        <span class="acm-dup-label">${escHtml(keep.label)}</span>
        <span class="acm-dup-tail">尾号 ${escHtml(keep.masked.slice(-4) || '无')}</span>
        <span class="acm-dup-count">×${entries.length} 条</span>
        <span class="acm-dup-src">${escHtml(srcs)}</span>
        ${keep.active ? '<span class="acm-fav-on">含当前生效</span>' : ''}
        ${extras.length ? `<span class="acm-dup-del">勾选删多余 ${extras.length} 条留 1 条</span>` : '<span class="acm-dup-del">只有 1 条，无多余副本</span>'}
    </label>`;
}
// fixed.12 名称折叠层：先按名称（同值不同名按尾号）折叠成一行汇总，点开才看尾号子行，默认全折叠。
// 打开检测只看到几行名称汇总；子行仍是名称+尾号合并行，每行一个勾选删多余副本留一条。
function dupFoldedRows(groups, preselect, foldBy) {
    const entries = groups.flat();
    const folds = {};
    for (const e of entries) {
        const foldKey = foldBy === 'masked' ? e.masked : e.label;
        (folds[foldKey] ||= []).push(e);
    }
    return Object.entries(folds)
        .sort((a, b) => b[1].length - a[1].length)
        .map(([foldKey, foldEntries]) => {
            const byBoth = {};
            for (const e of foldEntries) (byBoth[e.label + '\u0000' + e.masked] ||= []).push(e);
            const subGroups = Object.values(byBoth).sort((a, b) => b.length - a.length);
            const subRows = subGroups.map(g => dupMergedRow(g, preselect)).join('');
            const title = foldBy === 'masked'
                ? `尾号 ${escHtml(foldKey.slice(-4) || '无')}`
                : escHtml(foldKey);
            const subUnit = foldBy === 'masked' ? '个名称' : '个尾号';
            const hasExtras = subGroups.some(g => g.length > 1);
            return `<div class="acm-dup-fold acm-dup-fold-collapsed">
                <div class="acm-dup-fold-head">
                    <button type="button" class="menu_button acm-dup-fold-toggle" aria-expanded="false">▶</button>
                    <input type="checkbox" class="acm-dup-fold-check" title="勾选该名称下全部合并行（删多余副本留一条）"${hasExtras ? '' : ' disabled'}>
                    <b class="acm-dup-fold-name">${title}</b>
                    <span class="acm-dup-count">共 ${foldEntries.length} 条 / ${subGroups.length} ${subUnit}</span>
                </div>
                <div class="acm-dup-fold-body">${subRows}</div>
            </div>`;
        }).join('');
}
async function renderDuplicateKeys() {
    const box = $('#acm-dup-result');
    box.html('<small>扫描中…</small>');
    const { total, exact, sameNameDiff, sameValueDiff } = await scanDuplicateKeys();
    dupMergedExtras = {};
    dupMergeSeq = 0;
    let firstSection = true;
    const section = (key, title, groups, preselect, foldBy) => {
        if (!groups.length) return '';
        const n = groups.reduce((a, g) => a + g.length, 0);
        const foldCount = new Set(groups.flat().map(e => foldBy === 'masked' ? e.masked : e.label)).size;
        const open = firstSection; // 默认只展开首类，其余折叠；名称汇总行默认全折叠
        firstSection = false;
        return `<div class="acm-dup-section${open ? '' : ' acm-dup-collapsed'}" data-dup-section="${key}">
            <div class="acm-dup-head">
            <button type="button" class="menu_button acm-dup-toggle" data-section="${key}" aria-expanded="${open}">${open ? '▼' : '▶'}</button>
            <b>${title}（${groups.length} 组 / ${n} 条，折叠 ${foldCount} 行汇总）</b>
            <button class="menu_button acm-dup-select-all" data-section="${key}">全选本类</button>
            <button class="menu_button acm-dup-select-none" data-section="${key}">全不选</button></div>
            <div class="acm-dup-body">${dupFoldedRows(groups, preselect, foldBy)}</div></div>`;
    };
    const hasDup = exact.length || sameNameDiff.length || sameValueDiff.length;
    box.html(`
        <div class="acm-preview-box acm-dup-box">
            <div class="acm-preview-title">重复key检测：共 ${total} 条（按名称折叠汇总，点开看尾号子行，不露明文）</div>
            <div class="acm-dup-toolbar">
                <button class="menu_button" id="acm-dup-dedupe-exact">一键去重完全重复（保留一条）</button>
                <button class="menu_button" id="acm-dup-delete-checked">删除勾选组的多余副本</button>
            </div>
            <div class="acm-dup-scroll">
            ${section('exact', '同名同值（完全重复，可安全去重）', exact, true, 'label')}
            ${section('sameName', '同名不同值（鸡蛋可能各有额度，默认不预选，自己定）', sameNameDiff, false, 'label')}
            ${section('sameValue', '同值不同名（按尾号折叠）', sameValueDiff, false, 'masked')}
            ${hasDup ? '' : '<small>没有重复条目。</small>'}
            </div>
            <small>名称行勾选 = 该名称下全部尾号子行一起勾；子行勾选 = 删该尾号组多余副本、留一条（优先留当前生效）。删除前自动快照可恢复；值按掩码尾号比对，同尾号不同完整值极少数可能误判，确认后再删。</small>
        </div>`);
    // 名称汇总行勾选状态与子行同步（全勾/半勾/未勾）
    box.find('.acm-dup-fold').each(function() { syncDupFoldCheck($(this)); });
}
function syncDupFoldCheck(fold) {
    const subs = fold.find('.acm-dup-check:not(:disabled)');
    const checked = subs.filter(':checked').length;
    const head = fold.find('.acm-dup-fold-check');
    head.prop('checked', subs.length > 0 && checked === subs.length);
    head.prop('indeterminate', checked > 0 && checked < subs.length);
}
async function deleteSecretEntries(list, op) {
    if (!list.length) { toastr.warning('没勾选要删的条目', 'API配置管理器'); return; }
    if (!deleteSecretFn) { toastr.error('当前酒馆版本没有 deleteSecret 接口，无法删除', 'API配置管理器'); return; }
    if (!confirm(`${op}：删除 ${list.length} 条 key 条目？\n删前自动快照，可在下方 key 快照恢复。`)) return;
    if (!(await createKeySnapshot(op + '前自动快照'))) {
        toastr.error('快照没存上（本地存储满），已取消删除，先导出/清除旧快照', 'API配置管理器');
        return;
    }
    let okCount = 0, failCount = 0;
    for (const { secretKey, id } of list) {
        try { await deleteSecretFn(secretKey, id); okCount++; } catch (e) { failCount++; }
    }
    if (failCount) toastr.warning(`已删除 ${okCount} 条，${failCount} 条删除失败（看控制台），快照可恢复`, 'API配置管理器', { timeOut: 12000 });
    else toastr.success(`已删除 ${okCount} 条 key 条目`, 'API配置管理器');
    await renderDuplicateKeys();
}

// fixed.9 收藏渠道快速切换条（顶部）：收藏配置横排，点一下应用 URL+key+当前模型；原收藏置顶区保留在列表里
function renderFavBar() {
    const bar = $('#acm-fav-bar');
    if (!bar.length) return;
    const configs = extension_settings[MODULE_NAME].configs || [];
    const active = extension_settings[MODULE_NAME].activeConfig;
    const favs = configs.map((config, index) => ({ config, index })).filter(x => x.config.favorite);
    const isFavActive = c => active && active.name === c.name && (!active.url || normalizeStationUrl(active.url) === normalizeStationUrl(c.customUrl || c.url || ''));
    if (!favs.length) {
        bar.html('<small class="acm-fav-empty">还没有收藏渠道。在下方配置卡片点 ☆ 收藏，卡站/Naoya/PG 就会出现在这里一键切换。</small>');
        return;
    }
    bar.html(favs.map(({ config, index }) => {
        const isActive = isFavActive(config);
        const model = config.model || getConfigModels(config)[0] || '未设模型';
        const favKeys = getConfigKeys(config);
        const favKey = favKeys[config.activeKeyIndex] || favKeys[0];
        const dispInfo = disposableInfo(favKey);
        const dispHtml = !dispInfo ? '' : dispInfo.unset
            ? '<span class="acm-fav-disp">⏳一次性</span>'
            : dispInfo.expired
                ? `<span class="acm-fav-disp acm-disp-expired">⏳已失效·换key</span>`
                : `<span class="acm-fav-disp${dispInfo.soon ? ' acm-disp-soon' : ''}">⏳剩${fmtRemain(dispInfo.remainMs)}</span>`;
        return `<span class="acm-fav-chip${isActive ? ' active' : ''}${dispInfo?.expired ? ' disp-expired' : ''}">
            <button type="button" class="menu_button acm-fav-quick" data-index="${index}" title="一键切换到 ${escHtml(config.name)}（URL+key+当前模型）">★ ${escHtml(config.name)}<span class="acm-fav-model">${escHtml(model)}</span>${dispHtml}${isActive ? '<span class="acm-fav-on">生效中</span>' : ''}</button>
            <button type="button" class="menu_button acm-replace-key" data-index="${index}" title="同站填新 key 直达（保留URL/分组/收藏模型，旧key直接顶掉）">填新key</button>
        </span>`;
    }).join(''));
}

// 同站快速换 key（直达，不进编辑页不手动保存）：新 key 直接顶掉当前 key 一条，条数不变、旧 key 不留列表；
// 多 key 配置只替换当前生效那条（主动加的多条保留其余）；URL/分组/收藏模型/余额绑定（站名）不动，保存后直接应用
async function replaceConfigKeyDirect(index, newKey) {
    const config = extension_settings[MODULE_NAME].configs[index];
    if (!config || !newKey) return false;
    const keys = getConfigKeys(config).map(k => ({ ...k }));
    const idx = keys[config.activeKeyIndex] ? config.activeKeyIndex : 0;
    if (keys[idx]?.value === newKey) { toastr.warning('这个 key 已经是该渠道当前 key', 'API配置管理器'); return false; }
    if (!(await createKeySnapshot(`换key「${config.name}」前自动快照`))) {
        toastr.warning('快照没存上（本地存储满），继续换 key 但旧 key 无快照可恢复', 'API配置管理器', { timeOut: 10000 });
    }
    const wasDisposable = isDisposableKey(keys[idx]);
    const entry = { value: newKey, type: keys[idx]?.type || '自有', source: `换key ${fmtTime(Date.now())}`,
        disposable: wasDisposable || undefined,
        expiresAt: wasDisposable ? defaultDisposableExpiry() : undefined };
    if (keys.length) keys[idx] = entry; else keys.push(entry);
    config.keys = keys;
    config.activeKeyIndex = idx;
    config.key = newKey;
    saveSettingsDebounced();
    renderConfigList();
    toastr.success(`「${config.name}」新 key …${newKey.slice(-4)} 已填入并应用，旧 key 已顶掉${wasDisposable ? `；一次性key失效时间已重置为次日12:00（${fmtTime(entry.expiresAt)}）` : ''}`, 'API配置管理器');
    await applyConfig(config);
    return true;
}
async function replaceConfigKey(index) {
    const config = extension_settings[MODULE_NAME].configs[index];
    if (!config) return;
    const stashKey = extractFromStash($('#api-config-stash').val() || '').keys[0] || '';
    const input = prompt(`给「${config.name}」填新 key 直达（不进编辑页，保存并应用，旧 key 直接顶掉）：\n粘贴新 key；留空则用剪切板暂存识别到的 key${stashKey ? '（…' + stashKey.slice(-4) + '）' : '（暂存里没认到 key）'}`, '');
    if (input === null) return;
    const newKey = input.trim() || stashKey;
    if (!newKey) { toastr.warning('没拿到新 key，先把新 key 粘到剪切板暂存识别，或直接粘贴', 'API配置管理器'); return; }
    await replaceConfigKeyDirect(index, newKey);
}

function renderConfigList() {
    acmPvpFoundCache = null;
    renderFavBar();
    const container = $('#api-config-list');
    container.empty();

    const configs = extension_settings[MODULE_NAME].configs;

    if (configs.length === 0) {
        container.append('<div class="api-config-empty">暂无保存的配置</div>');
        return;
    }

    // 收藏置顶收纳区，点一条应用
    const favs = configs.map((config, index) => ({ config, index })).filter(x => x.config.favorite);
    if (favs.length) {
        container.append('<div class="api-config-group-header api-config-fav-header"><span>★ 收藏</span><span class="api-config-group-count">(' + favs.length + ')</span></div>');
        const favContent = $('<div class="api-config-group-content"></div>');
        favs.forEach(({ config, index }) => favContent.append(buildConfigItem(config, index)));
        container.append(favContent);
    }

    // 按分组组织配置
    const grouped = {};
    configs.forEach((config, index) => {
        const groupName = config.group || '未分组';
        if (!grouped[groupName]) {
            grouped[groupName] = [];
        }
        grouped[groupName].push({ config, index });
    });

    // 渲染每个分组
    Object.keys(grouped).sort().forEach(groupName => {
        const groupItems = grouped[groupName];

        const groupHeader = $(`
            <div class="api-config-group-header" data-group="${escHtml(groupName)}">
                <i class="fa-solid fa-chevron-down"></i>
                <span>${escHtml(groupName)}</span>
                <span class="api-config-group-count">(${groupItems.length})</span>
                <button class="menu_button acm-group-rename" data-group="${escHtml(groupName)}" title="改名/合并到已有分组">重分组</button>
            </div>
        `);

        const groupContent = $('<div class="api-config-group-content"></div>');

        groupItems.forEach(({ config, index }) => {
            groupContent.append(buildConfigItem(config, index));
        });

        container.append(groupHeader);
        container.append(groupContent);

        // 应用保存的折叠状态
        const isCollapsed = extension_settings[MODULE_NAME].collapsedGroups[groupName];
        if (isCollapsed) {
            groupContent.hide();
            groupHeader.find('i').removeClass('fa-chevron-down').addClass('fa-chevron-right');
        }
    });
}

// 编辑配置
function editConfig(index) {
    const config = extension_settings[MODULE_NAME].configs[index];

    // 填充表单
    $('#api-config-name').val(config.name);
    $('#api-config-group').val(config.group || '');
    $('#api-config-source').val(normalizeSource(config.source)).trigger('change');
    $('#api-config-url').val((typeof config.customUrl === 'string' ? config.customUrl : config.url) || '');
    renderKeyRows(getConfigKeys(config));
    $('#api-config-reverse-proxy').val(config.reverseProxy || '');
    $('#api-config-proxy-password').val(config.proxyPassword || '');
    $('#api-config-model').val(getConfigModels(config).join(', '));
    $('#api-config-note').val(config.note || '');
    $('#api-config-rpm').val(config.rpmTag || '');
    $('#api-config-favorite').prop('checked', !!config.favorite);

    // 隐藏并清空上一站的模型清单（按 URL 隔离，编辑别站不串清单）
    clearFetchedModels();

    syncCurrentGroupLabel();
    switchAcmTab('new');
    // 设置编辑模式（记身份，列表增删导致下标漂移时保存前能发现）
    editingIndex = index;
    editingIdentity = configIdentity(config);
    $('#api-config-save').text('更新配置');
    $('#api-config-cancel').show(); // 显示取消按钮

    // 滚动到表单顶部
    $('#api-config-name')[0].scrollIntoView();

    // 聚焦到名称字段
    $('#api-config-name').focus();

    toastr.info(`正在编辑配置: ${config.name}`, 'API配置管理器');
}

// 取消编辑配置
function cancelEditConfig() {
    // 重置编辑状态
    editingIndex = -1; editingIdentity = '';
    $('#api-config-save').text('保存配置');
    $('#api-config-cancel').hide(); // 隐藏取消按钮

    // 清空表单
    $('#api-config-name').val('');
    $('#api-config-group').val('');
    $('#api-config-url').val('');
    renderKeyRows([]);
    $('#api-config-reverse-proxy').val('');
    $('#api-config-proxy-password').val('');
    $('#api-config-model').val('');
    $('#api-config-note').val('');
    $('#api-config-rpm').val('');
    $('#api-config-favorite').prop('checked', false);
    clearFetchedModels();
    syncCurrentGroupLabel();
    updateFormBySource($('#api-config-source').val());

    toastr.info('已取消编辑，切换到新建配置模式', 'API配置管理器');
}


// fixed.9 三标签页：1新建API / 2分组 / 3常用模板。切页只显隐面板，表单 DOM 不动，填写不丢。
function switchAcmTab(name) {
    $('.acm-tab-btn').each(function () {
        const on = $(this).data('acm-tab') === name;
        $(this).toggleClass('active', on).attr('aria-selected', on ? 'true' : 'false');
    });
    $('.acm-tab-panel').each(function () {
        $(this).prop('hidden', $(this).data('acm-panel') !== name);
    });
}
function syncCurrentGroupLabel() {
    const g = ($('#api-config-group').val() || '').trim();
    $('#acm-current-group').text(g || '未选');
    $('.acm-group-chip').each(function () {
        $(this).toggleClass('active', $(this).data('group') === g);
    });
}
function pickUrlTemplate(index) {
    const t = URL_TEMPLATES[parseInt(index)];
    if (!t) return;
    $('#api-config-url').val(t.url).trigger('input');
    if (!$('#api-config-name').val().trim()) $('#api-config-name').val(t.name);
    $('#api-config-url-template').val(String(index));
    switchAcmTab('new');
    toastr.info(t.hint, 'API配置管理器');
}

// 创建UI
async function createUI() {
    $('.api_config_settings').remove(); // 热更重挂不叠两份面板
    try {
        // 直接使用内联HTML而不是模板文件
        const settingsHtml = `
            <div class="api_config_settings">
                <div class="inline-drawer">
                    <div class="inline-drawer-toggle inline-drawer-header">
                        <div class="api-config-header">
                            <div class="api-config-title">
                                <b>API配置管理器</b>
                                <span class="api-config-version">v${EXTENSION_INFO.version}</span>
                            </div>
                            <div class="api-config-actions">
                                <button id="api-config-update" class="menu_button api-config-update-btn" title="从 GitHub 拉最新主体代码热更，免刷新立即生效">
                                    <i class="fa-solid fa-download"></i> 热更新
                                </button>
                            </div>
                        </div>
                        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                    </div>
                    <div class="inline-drawer-content">
                        <div class="api-config-section acm-favbar-section">
                            <h4>收藏渠道快速切换</h4>
                            <div id="acm-fav-bar" class="acm-fav-bar"></div>
                            <small>点站名直接应用该站 URL+key+当前模型，不用下滑找分组；中午 key 失效：剪切板暂存粘新 key 识别后选渠道直达，或点站旁「填新key」；旧 key 直接顶掉只留一条。</small>
                        </div>
                        <div class="acm-tabs" role="tablist" aria-label="API配置管理器分页">
                            <button type="button" class="menu_button acm-tab-btn active" data-acm-tab="new" role="tab" aria-selected="true">1 新建API</button>
                            <button type="button" class="menu_button acm-tab-btn" data-acm-tab="group" role="tab" aria-selected="false">2 分组</button>
                            <button type="button" class="menu_button acm-tab-btn" data-acm-tab="template" role="tab" aria-selected="false">3 常用模板</button>
                        </div>
                        <div class="acm-tab-panel" data-acm-panel="new">
                        <div class="api-config-section">
                            <h4>剪切板暂存</h4>
                            <textarea id="api-config-stash" class="text_pole" rows="4" placeholder="把 DC 复制的整段粘这里，自动认 url 和 key；人工加码的在这里手动选字。内容持久保存，断网刷新不丢。"></textarea>
                            <div class="acm-stash-actions">
                                <button id="api-config-stash-extract" class="menu_button">识别 url / key</button>
                                <button id="api-config-stash-sel-url" class="menu_button">选中文字填URL</button>
                                <button id="api-config-stash-sel-key" class="menu_button">选中文字填Key</button>
                                <button id="api-config-stash-clear" class="menu_button">清空暂存</button>
                            </div>
                            <div id="api-config-stash-result"></div>
                        </div>
                        <div class="api-config-section">
                            <h4>添加新配置</h4>
                            <div class="flex-container flexFlowColumn flexGap5">
                                <input type="text" id="api-config-name" placeholder="配置名称 (例如: OpenAI GPT-4)" class="text_pole">
                                <div class="acm-current-group-row">
                                    <span>分组：<b id="acm-current-group">未选</b></span>
                                    <button type="button" id="acm-goto-group" class="menu_button">去页面2选分组</button>
                                </div>
                                <select id="api-config-source" class="text_pole">
                                    <option value="${CHAT_COMPLETION_SOURCES.CUSTOM}">Custom (OpenAI兼容)</option>
                                    <option value="${CHAT_COMPLETION_SOURCES.MAKERSUITE}">Google AI Studio</option>
                                </select>
                                <input type="text" id="api-config-url" placeholder="Custom API URL (例如: https://api.openai.com/v1)" class="text_pole">
                                <div id="api-config-keys"></div>
                                <button id="api-config-add-key" class="menu_button">+ 加一个 key（同地址多key/群友鸡蛋）</button>
                                <small>每 key 可填来源群友ID、类型（周限/月限/一次性）、冷却小时；撞墙后在卡片点「撞墙冷却」开始倒计时。</small>
                                <input type="text" id="api-config-reverse-proxy" placeholder="反代服务器URL (可选)" class="text_pole" style="display: none;">
                                <input type="password" id="api-config-proxy-password" placeholder="反代密码/Token (可选)" class="text_pole" style="display: none;">
                                <div class="flex-container flexGap5 model-input-container">
                                    <textarea id="api-config-model" rows="2" placeholder="首选模型，可填多个（逗号/换行分隔，例如: pg-gemini-helium, pg-gemini-4-hydrogen）" class="text_pole" style="flex: 1;"></textarea>
                                    <button id="api-config-fetch-models" class="menu_button" style="white-space: nowrap;">获取模型</button>
                                </div>
                                <div id="api-config-model-picker" style="display: none;">
                                    <input type="text" id="api-config-model-search" placeholder="搜索过滤模型（例如: helium）" class="text_pole">
                                    <div id="api-config-model-list"></div>
                                </div>
                                <small>获取模型后按家族分段（Gemini 内再分 3.6/3.8/4he/4hy/4a/4c），模型名右边 ☆ 点成 ★ 收藏到本配置；收藏的模型在下方卡片上一键切换，只换模型不换 URL/key，不用重拉列表。</small>
                                <input type="text" id="api-config-note" placeholder="站点备注小字 (可选，例如: 新鲜鸡蛋/易死)" class="text_pole">
                                <input type="text" id="api-config-rpm" placeholder="RPM标签 (可选，例如: 3；留空从分组名/备注识别3RPM，应用时自动写PVP重试间隔)" class="text_pole">
                                <label class="checkbox_label"><input type="checkbox" id="api-config-favorite"> 收藏（置顶收纳区）</label>
                                <label class="checkbox_label"><input type="checkbox" id="api-config-apply-after-save" checked> 保存后立即应用（切换URL+key并连接）</label>
                                <div class="flex-container flexGap5 button-container">
                                    <button id="api-config-save" class="menu_button">保存配置</button>
                                    <button id="api-config-cancel" class="menu_button" style="display: none;">❌ 取消</button>
                                </div>
                            </div>
                            <small id="api-config-source-hint">Custom：使用OpenAI兼容接口（可用于反代OpenAI兼容服务）。</small>
                        </div>
                        </div>
                        <div class="acm-tab-panel" data-acm-panel="group" hidden>
                        <div class="api-config-section">
                            <h4>选分组（给页面1的新建/编辑配置用）</h4>
                            <input type="text" id="api-config-group" list="api-config-group-list" placeholder="分组：下拉选已有/模板，或打新名" class="text_pole"><datalist id="api-config-group-list"></datalist>
                            <small>点下面已有分组直接选好并跳回页面1；打新名后切回页面1保存即建组。留空=未分组。</small>
                            <div id="acm-group-chips" class="acm-chip-row"></div>
                            <div class="acm-action-row">
                                <button type="button" id="acm-group-clear" class="menu_button">清空分组（未分组）</button>
                                <button type="button" id="acm-group-back" class="menu_button">选好了，回页面1</button>
                            </div>
                        </div>
                        <div class="api-config-section">
                            <h4>分组管理</h4>
                            <div class="acm-action-row">
                                <button id="api-config-snapshot" class="menu_button" title="只快照分组归属，不存key；可多份，随时一键恢复">快照当前分组</button>
                                <button id="api-config-autoclassify" class="menu_button" title="官方站按站名、公益按RPM保留；预览勾选确认后执行，执行前自动快照">自动归类建议</button>
                                <button id="api-config-merge-case" class="menu_button" title="3RPM/3rpm 这类大小写重复分组并成一个">合并大小写重复分组</button>
                            </div>
                            <small>重分组在下方配置列表的分组头上点「重分组」；改名前自动快照，可一键恢复原分组。</small>
                            <div id="api-config-snapshots"></div>
                            <div id="api-config-autoclassify-preview"></div>
                        </div>
                        </div>
                        <div class="acm-tab-panel" data-acm-panel="template" hidden>
                        <div class="api-config-section">
                            <h4>常用地址模板</h4>
                            <select id="api-config-url-template" class="text_pole"><option value="">常用地址模板（选了自动填URL，贴key保存）</option>${URL_TEMPLATES.map((t,i)=>`<option value="${i}">${t.name} · ${t.url}</option>`).join('')}</select>
                            <small>点模板卡片自动填 URL（名称空时带模板名）并跳回页面1贴 key。</small>
                            <div class="acm-template-list">
                                ${URL_TEMPLATES.map((t,i)=>`<button type="button" class="menu_button acm-template-pick" data-template-index="${i}"><b>${t.name}</b><span class="acm-template-url">${t.url}</span><span class="acm-template-hint">${t.hint}</span></button>`).join('')}
                            </div>
                        </div>
                        </div>
                        <div class="api-config-section acm-saved-section">
                            <h4>已保存的配置</h4>
                            <div class="acm-action-row">
                                <button id="api-config-check-all" class="menu_button">检测全部站点</button>
                                <button id="acm-detect-dup-keys" class="menu_button" title="扫描酒馆原生 API key 下拉里的重复条目（只看名称/尾号，不露明文）">检测重复key</button>
                            </div>
                            <div id="acm-dup-result"></div>
                            <div class="acm-key-snap-head">
                                <b>key 快照备份</b>
                                <small>整页备份：换key/去重/批量删除前自动快照全部配置与key条目，按日期列。本地快照存浏览器明文（云酒馆站方可能看到本地存储，介意就导出后清除）；导出必须设密码加密，密码不保存不上传。</small>
                            </div>
                            <div class="acm-action-row">
                                <button id="acm-key-snap-import" class="menu_button">导入加密备份恢复</button>
                                <button id="acm-key-snap-clear" class="menu_button">清除本地快照</button>
                                <input type="file" id="acm-key-snap-file" accept=".json,application/json" style="display:none">
                            </div>
                            <div id="acm-key-snapshots"></div>
                            <div id="api-config-list"></div>
                        </div>
                    </div>
                </div>
            </div>
        `;

        // 首先尝试添加到API连接界面（自定义API部分）
        const customApiForm = $('#custom_form');
        if (customApiForm.length > 0) {
            // 在自定义API表单后添加配置管理器
            customApiForm.after(settingsHtml);
            return;
        }

        // 如果API连接界面不可用，回退到扩展设置
        const container = $('#extensions_settings');
        if (container.length > 0) {
            container.append(settingsHtml);
        } else {
            // 尝试其他可能的容器
            const altContainer = $('#extensions_settings2');
            if (altContainer.length > 0) {
                altContainer.append(settingsHtml);
            } else {
                console.error('找不到扩展设置容器，API配置管理器UI可能无法正常显示');
            }
        }
    } catch (error) {
        console.error('创建UI时出错:', error);
    }
}



// 绑定事件
function bindEvents() {
    // 保存新配置
    $(document).on('click.acmApp', '#api-config-save', saveNewConfig);

    // 取消编辑配置
    $(document).on('click.acmApp', '#api-config-cancel', cancelEditConfig);

    // 获取模型列表
    $(document).on('click.acmApp', '#api-config-fetch-models', fetchAvailableModels);

    // 地址模板（页面3）：选了自动填 url，名称空时带上模板名，跳回页面1贴 key
    $(document).on('change.acmApp', '#api-config-url-template', function() {
        pickUrlTemplate($(this).val());
    });
    $(document).on('click.acmApp', '.acm-template-pick', function() {
        pickUrlTemplate($(this).data('template-index'));
    });

    // fixed.9 三标签页切换 + 分组选择联动
    $(document).on('click.acmApp', '.acm-tab-btn', function() {
        switchAcmTab($(this).data('acm-tab'));
    });
    $(document).on('click.acmApp', '#acm-goto-group', function() { switchAcmTab('group'); });
    $(document).on('click.acmApp', '#acm-group-back', function() { syncCurrentGroupLabel(); switchAcmTab('new'); });
    $(document).on('click.acmApp', '#acm-group-clear', function() {
        $('#api-config-group').val('');
        syncCurrentGroupLabel();
        switchAcmTab('new');
    });
    $(document).on('click.acmApp', '.acm-group-chip', function() {
        $('#api-config-group').val($(this).data('group'));
        syncCurrentGroupLabel();
        switchAcmTab('new');
    });
    $(document).on('input.acmApp change.acmApp', '#api-config-group', syncCurrentGroupLabel);

    // URL 改到别的站：旧站模型清单作废，不串站（同 URL 多 key 不受影响）
    $(document).on('input.acmApp change.acmApp', '#api-config-url', function() {
        if (fetchedModels.length && normalizeStationUrl($(this).val()) !== fetchedModelsForUrl) clearFetchedModels();
    });

    // 切换来源（更新表单展示）
    $(document).on('change.acmApp', '#api-config-source', function () {
        updateFormBySource($(this).val());
    });

    // 分组折叠/展开
    $(document).on('click.acmApp', '.api-config-group-header:not(.api-config-fav-header)', function() {
        const header = $(this);
        const groupName = header.data('group');
        const content = header.next('.api-config-group-content');
        const icon = header.find('i');

        // 在动画前检测当前状态
        const willBeCollapsed = content.is(':visible');

        content.toggle();
        icon.toggleClass('fa-chevron-down fa-chevron-right');

        // 保存折叠状态
        extension_settings[MODULE_NAME].collapsedGroups[groupName] = willBeCollapsed;
        saveSettingsDebounced();
    });

    // 热更新：交给加载壳拉远程主体代码免刷新重载；无加载壳（旧装法直跑主体）退回 git 更新流程
    $(document).on('click.acmApp', '#api-config-update', async function(e) {
        e.stopPropagation();
        e.preventDefault();
        if (typeof globalThis.__ACM_HOT_UPDATE__ === 'function') {
            await globalThis.__ACM_HOT_UPDATE__();
            return;
        }
        const button = $('#api-config-update');
        const originalHtml = button.html();
        button.html('<i class="fa-solid fa-spinner fa-spin"></i> 检查中...').prop('disabled', true);
        try {
            const updateInfo = await checkExtensionStatus();
            if (updateInfo.hasUpdate) {
                const message = `发现新版本${updateInfo.remoteVersion ? ' v' + updateInfo.remoteVersion : ''}（当前 v${updateInfo.currentVersion}）\n\n只更新本插件，是否立即更新？`;
                if (confirm(message)) {
                    button.html(originalHtml).prop('disabled', false);
                    await updateExtension(updateInfo.remoteVersion);
                    return;
                }
            } else if (updateInfo.unverified) {
                toastr.warning(`远程版本号没查到（网络问题），不能确认是否最新（当前 v${updateInfo.currentVersion}），稍后再点一次`, 'API配置管理器', { timeOut: 10000 });
            } else {
                toastr.info(`当前已是最新版本 v${updateInfo.currentVersion}`, 'API配置管理器');
            }
        } catch (error) {
            console.error('检查更新失败:', error);
            toastr.error(`检查更新失败: ${error.message}`, 'API配置管理器');
        } finally {
            button.html(originalHtml).prop('disabled', false);
        }
    });

    // 模型搜索过滤
    let acmModelSearchTimer = null;
    $(document).on('input.acmApp', '#api-config-model-search', function() {
        clearTimeout(acmModelSearchTimer);
        acmModelSearchTimer = setTimeout(renderModelPicker, 120);
    });
    // Pin/取消 Pin：只 pin 的进上方模型框并显示在卡片
    $(document).on('click.acmApp', '.api-config-model-pin', function() {
        const model = $(this).data('model');
        let pinned = parseModels($('#api-config-model').val());
        pinned = pinned.includes(model) ? pinned.filter(m => m !== model) : [...pinned, model];
        $('#api-config-model').val(pinned.join(', '));
        renderModelPicker();
    });

    // 重复key检测 + 多选批量删 + 快照导出/恢复
    $(document).on('click.acmApp', '#acm-detect-dup-keys', renderDuplicateKeys);
    $(document).on('click.acmApp', '.acm-dup-select-all', function() {
        const sec = $(`.acm-dup-section[data-dup-section="${$(this).data('section')}"]`);
        sec.find('.acm-dup-check:not(:disabled)').prop('checked', true);
        sec.find('.acm-dup-fold').each(function() { syncDupFoldCheck($(this)); });
    });
    $(document).on('click.acmApp', '.acm-dup-select-none', function() {
        const sec = $(`.acm-dup-section[data-dup-section="${$(this).data('section')}"]`);
        sec.find('.acm-dup-check').prop('checked', false);
        sec.find('.acm-dup-fold').each(function() { syncDupFoldCheck($(this)); });
    });
    $(document).on('click.acmApp', '.acm-dup-fold-toggle', function() {
        const fold = $(this).closest('.acm-dup-fold');
        const collapsed = fold.toggleClass('acm-dup-fold-collapsed').hasClass('acm-dup-fold-collapsed');
        $(this).text(collapsed ? '▶' : '▼').attr('aria-expanded', String(!collapsed));
    });
    $(document).on('change.acmApp', '.acm-dup-fold-check', function() {
        const fold = $(this).closest('.acm-dup-fold');
        fold.find('.acm-dup-check:not(:disabled)').prop('checked', this.checked);
        syncDupFoldCheck(fold);
    });
    $(document).on('change.acmApp', '.acm-dup-check', function() {
        syncDupFoldCheck($(this).closest('.acm-dup-fold'));
    });
    $(document).on('click.acmApp', '.acm-dup-toggle', function() {
        const sec = $(this).closest('.acm-dup-section');
        const collapsed = sec.toggleClass('acm-dup-collapsed').hasClass('acm-dup-collapsed');
        $(this).text(collapsed ? '▶' : '▼').attr('aria-expanded', String(!collapsed));
    });
    $(document).on('click.acmApp', '#acm-dup-delete-checked', async function() {
        // 合并行勾选展开为该组多余副本清单（留一条不删）
        const seen = new Set();
        const list = [];
        $('.acm-dup-check:checked').each(function() {
            for (const item of dupMergedExtras[$(this).data('merge-id')] || []) {
                const k = item.secretKey + '\u0000' + item.id;
                if (!seen.has(k)) { seen.add(k); list.push(item); }
            }
        });
        await deleteSecretEntries(list, '批量删除重复key多余副本');
    });
    $(document).on('click.acmApp', '#acm-dup-dedupe-exact', async function() {
        const { exact } = await scanDuplicateKeys();
        const list = [];
        exact.forEach(g => {
            const keep = g.find(e => e.active) || g[0];
            g.forEach(e => { if (e !== keep) list.push({ secretKey: e.secretKey, id: e.id }); });
        });
        if (!list.length) { toastr.info('没有完全重复条目可去重', 'API配置管理器'); return; }
        await deleteSecretEntries(list, '一键去重完全重复key');
    });
    $(document).on('click.acmApp', '.acm-key-snap-export', function() { exportKeySnapshot($(this).data('id')); });
    $(document).on('click.acmApp', '.acm-key-snap-restore', function() { restoreKeySnapshot($(this).data('id')); });
    $(document).on('click.acmApp', '#acm-key-snap-import', function() { $('#acm-key-snap-file').trigger('click'); });
    $(document).on('change.acmApp', '#acm-key-snap-file', async function() {
        const file = this.files?.[0];
        this.value = '';
        if (file) await importEncryptedBackup(file);
    });
    $(document).on('click.acmApp', '#acm-key-snap-clear', function() {
        if (!confirm('清除全部本地 key 快照？导出过的加密备份不受影响。')) return;
        localStorage.removeItem(KEY_SNAPSHOT_STORE);
        renderKeySnapshots();
        toastr.success('本地快照已清除', 'API配置管理器');
    });

    // 收藏渠道快速切换：点站名直接应用 URL+key+当前模型
    $(document).on('click.acmApp', '.acm-fav-quick', async function() {
        const config = extension_settings[MODULE_NAME].configs[parseInt($(this).data('index'))];
        if (config) await applyConfig(config);
    });
    // 暂存识别 key 直接填入某渠道（收藏优先列），不进编辑页
    $(document).on('click.acmApp', '.acm-stash-key-to-channel', async function() {
        const idx = parseInt($(this).closest('.acm-stash-channel-row').find('.acm-stash-channel').val());
        await replaceConfigKeyDirect(idx, $(this).data('val'));
    });
    // 同站换 key（快捷条/卡片）
    $(document).on('click.acmApp', '.acm-replace-key', function() {
        replaceConfigKey(parseInt($(this).data('index')));
    });

    // 应用配置
    $(document).on('click.acmApp', '.api-config-apply', async function() {
        const index = parseInt($(this).data('index'));
        const config = extension_settings[MODULE_NAME].configs[index];
        await applyConfig(config);
    });

    // 多模型：点模型按钮用该模型应用，url+key 不变
    $(document).on('click.acmApp', '.api-config-apply-model', async function() {
        const index = parseInt($(this).data('index'));
        const config = extension_settings[MODULE_NAME].configs[index];
        await applyConfig(config, $(this).data('model'));
    });

    // 编辑配置
    $(document).on('click.acmApp', '.api-config-edit', function() {
        const index = parseInt($(this).data('index'));
        editConfig(index);
    });

    // 收藏切换
    $(document).on('click.acmApp', '.api-config-fav', function() {
        const index = parseInt($(this).data('index'));
        const config = extension_settings[MODULE_NAME].configs[index];
        config.favorite = config.favorite ? undefined : true;
        saveSettingsDebounced();
        renderConfigList();
    });

    // 单个检测
    $(document).on('click.acmApp', '.api-config-check', async function() {
        const index = parseInt($(this).data('index'));
        $(this).prop('disabled', true).text('检测中');
        await checkConfigHealth(index);
    });

    $(document).on('click.acmApp', '#api-config-check-all', checkAllHealth);

    // 剪切板暂存：持久保存
    $(document).on('input.acmApp', '#api-config-stash', function() {
        extension_settings[MODULE_NAME].clipboardStash = $(this).val();
        try { localStorage.setItem('acm-clipboard-stash', $(this).val()); } catch (e) {}
        saveSettingsDebounced();
    });
    $(document).on('click.acmApp', '#api-config-stash-extract', renderStashExtract);
    $(document).on('click.acmApp', '.api-config-stash-fill', function() {
        const target = $(this).data('target');
        if (target === 'key') {
            let empty = $('.acm-key-value').filter((_, el) => !el.value).first();
            if (!empty.length) { $('#api-config-keys').append(keyRowHtml({})); empty = $('.acm-key-value').last(); }
            empty.val($(this).data('val')).trigger('input');
        } else {
            $(target).val($(this).data('val')).trigger('input');
        }
        toastr.success('已填入', 'API配置管理器');
    });
    $(document).on('click.acmApp', '#api-config-stash-sel-url, #api-config-stash-sel-key', function() {
        const ta = document.getElementById('api-config-stash');
        const sel = ta.value.substring(ta.selectionStart, ta.selectionEnd).trim();
        if (!sel) { toastr.warning('先在暂存框里选中文字', 'API配置管理器'); return; }
        if (this.id.endsWith('url')) $('#api-config-url').val(sel).trigger('input');
        else {
            let empty = $('.acm-key-value').filter((_, el) => !el.value).first();
            if (!empty.length) { $('#api-config-keys').append(keyRowHtml({})); empty = $('.acm-key-value').last(); }
            empty.val(sel).trigger('input');
        }
        toastr.success('已填入选中文字', 'API配置管理器');
    });
    $(document).on('click.acmApp', '#api-config-stash-clear', function() {
        $('#api-config-stash').val('');
        $('#api-config-stash-result').empty();
        extension_settings[MODULE_NAME].clipboardStash = '';
        try { localStorage.removeItem('acm-clipboard-stash'); } catch (e) {}
        saveSettingsDebounced();
    });

    // 多 key 表单行增删
    $(document).on('click.acmApp', '#api-config-add-key', function() { $('#api-config-keys').append(keyRowHtml({})); });
    $(document).on('click.acmApp', '.acm-key-del', function() {
        if ($('#api-config-keys .acm-key-row').length <= 1) { const row = $(this).closest('.acm-key-row'); row.find('input').val(''); row.find('.acm-key-disposable').prop('checked', false); row.find('.acm-key-expires').prop('disabled', true); return; }
        $(this).closest('.acm-key-row').remove();
    });
    // 一次性key勾选/类型联动：勾上或选类型「一次性」就启用失效时间，空着默认次日12:00
    $(document).on('change.acmApp', '.acm-key-disposable, .acm-key-type', function() {
        const row = $(this).closest('.acm-key-row');
        const on = row.find('.acm-key-disposable').prop('checked') || row.find('.acm-key-type').val() === '一次性';
        if (on) row.find('.acm-key-disposable').prop('checked', true);
        const exp = row.find('.acm-key-expires');
        exp.prop('disabled', !on);
        if (on && !exp.val()) exp.val(toLocalInputValue(defaultDisposableExpiry()));
    });
    // 卡片点 key 应用（url 不变换 key）
    $(document).on('click.acmApp', '.acm-apply-key', async function() {
        const index = parseInt($(this).data('index'));
        await applyConfig(extension_settings[MODULE_NAME].configs[index], null, parseInt($(this).data('key-index')));
    });
    // 撞墙标记冷却：优先粘贴报错解析，解析不到手动填小时
    $(document).on('click.acmApp', '.acm-mark-cooldown', function() {
        const config = extension_settings[MODULE_NAME].configs[parseInt($(this).data('index'))];
        const entry = getConfigKeys(config)[parseInt($(this).data('key-index'))];
        if (!entry) return;
        config.keys = getConfigKeys(config);
        const pasted = prompt('粘贴报错文本自动解析冷却（Retry-After/小时/重置时间），没有就留空确定后手动填小时：', '');
        if (pasted === null) return;
        let hours = pasted ? parseCooldownHours(pasted) : null;
        if (!hours) {
            const manual = prompt('冷却多少小时？（周限168 / 月限720 / 日限24）', String(entry.cooldownHours || (entry.type === '周限' ? 168 : entry.type === '月限' ? 720 : entry.type === '日限' ? 24 : '')));
            if (manual === null) return;
            hours = parseFloat(manual);
        }
        if (!hours || hours <= 0) { toastr.warning('没解析到冷却时长', 'API配置管理器'); return; }
        startCooldown(entry, hours);
        saveSettingsDebounced(); renderConfigList();
        toastr.success(`冷却倒计时开始，${fmtRemain(hours * 3600e3)} 后到期可蹬`, 'API配置管理器');
    });
    $(document).on('click.acmApp', '.acm-clear-cooldown', function() {
        const config = extension_settings[MODULE_NAME].configs[parseInt($(this).data('index'))];
        const entry = getConfigKeys(config)[parseInt($(this).data('key-index'))];
        if (entry) { delete entry.cooldownStartAt; saveSettingsDebounced(); renderConfigList(); }
    });
    // 重分组：分组批量改名/合并
    $(document).on('click.acmApp', '.acm-group-rename', function(e) {
        e.stopPropagation();
        const oldName = $(this).data('group');
        const existing = [...new Set(extension_settings[MODULE_NAME].configs.map(c => c.group).filter(Boolean))];
        const newName = prompt(`把分组「${oldName}」改名为（填已有分组名即合并）：\n已有：${existing.join(' / ')}\n模板：${GROUP_TEMPLATES.join(' / ')}`, oldName === '未分组' ? '' : oldName);
        if (newName === null) return;
        const target = newName.trim();
        if (target !== oldName) createGroupSnapshot('重分组前自动快照');
        let n = 0;
        for (const c of extension_settings[MODULE_NAME].configs) {
            if ((c.group || '未分组') === oldName) { c.group = target || undefined; n++; }
        }
        const cg = extension_settings[MODULE_NAME].collapsedGroups;
        if (cg[oldName] !== undefined) { cg[target || '未分组'] = cg[oldName]; delete cg[oldName]; }
        saveSettingsDebounced(); refreshGroupOptions(); renderConfigList();
        toastr.success(`已把 ${n} 条配置移到分组「${target || '未分组'}」`, 'API配置管理器');
    });
    // 合并大小写重复分组（3RPM/3rpm）
    $(document).on('click.acmApp', '#api-config-merge-case', function() {
        const byLower = {};
        for (const c of extension_settings[MODULE_NAME].configs) {
            if (!c.group) continue;
            const k = c.group.toLowerCase();
            byLower[k] = byLower[k] || {};
            byLower[k][c.group] = (byLower[k][c.group] || 0) + 1;
        }
        let merged = 0;
        if (Object.values(byLower).some(v => Object.keys(v).length > 1)) createGroupSnapshot('合并大小写分组前自动快照');
        for (const variants of Object.values(byLower)) {
            const names = Object.keys(variants);
            if (names.length < 2) continue;
            const keep = names.sort((a, b) => variants[b] - variants[a])[0];
            for (const c of extension_settings[MODULE_NAME].configs) {
                if (c.group && names.includes(c.group) && c.group !== keep) { c.group = keep; merged++; }
            }
        }
        saveSettingsDebounced(); refreshGroupOptions(); renderConfigList();
        toastr.success(merged ? `已合并 ${merged} 条到同名分组` : '没有大小写重复分组', 'API配置管理器');
    });

    // 分组快照：多份带时间，恢复只还原分组归属
    $(document).on('click.acmApp', '#api-config-snapshot', function() {
        const label = prompt('快照名称（留空自动带时间）：', '');
        if (label === null) return;
        const snapshot = createGroupSnapshot(label);
        toastr.success(`已快照当前分组「${snapshot.name}」（${snapshot.assignments.length} 条），重分组后随时一键恢复`, 'API配置管理器');
    });
    $(document).on('click.acmApp', '.acm-snap-restore', function() { restoreGroupSnapshot($(this).data('id')); });
    $(document).on('click.acmApp', '.acm-snap-delete', function() {
        const settings = extension_settings[MODULE_NAME];
        const snapshot = (settings.groupSnapshots || []).find(s => s.id === $(this).data('id'));
        if (!snapshot || !confirm(`删除快照「${snapshot.name}」？配置本身不受影响。`)) return;
        settings.groupSnapshots = settings.groupSnapshots.filter(s => s.id !== snapshot.id);
        saveSettingsDebounced(); renderSnapshots();
    });
    // 自动归类：预览勾选确认后执行，执行前自动快照
    $(document).on('click.acmApp', '#api-config-autoclassify', renderAutoClassifyPreview);
    $(document).on('click.acmApp', '#api-config-autoclassify-all', () => $('.acm-preview-check').prop('checked', true));
    $(document).on('click.acmApp', '#api-config-autoclassify-none', () => $('.acm-preview-check').prop('checked', false));
    $(document).on('click.acmApp', '#api-config-autoclassify-cancel', () => $('#api-config-autoclassify-preview').empty());
    $(document).on('click.acmApp', '#api-config-autoclassify-apply', function() {
        const checked = $('.acm-preview-check:checked');
        if (!checked.length) { toastr.warning('没勾选要执行的', 'API配置管理器'); return; }
        createGroupSnapshot('自动归类前自动快照');
        let n = 0;
        checked.each(function() {
            const config = extension_settings[MODULE_NAME].configs[parseInt($(this).data('index'))];
            if (config) { config.group = $(this).data('group') || undefined; n++; }
        });
        saveSettingsDebounced(); refreshGroupOptions(); renderConfigList(); renderSnapshots();
        $('#api-config-autoclassify-preview').empty();
        toastr.success(`已自动归类 ${n} 条（执行前已快照，不满意一键恢复）`, 'API配置管理器');
    });
    // RPM 联动：手动立即写入 PVP（应用配置时也会自动写）
    $(document).on('click.acmApp', '.acm-write-retry-ms', function() {
        const ms = parseInt($(this).data('ms'));
        const rpm = parseFloat($(this).data('rpm'));
        const result = writePvpRetryMs(ms, rpm, '');
        if (result.written) toastr.success(`PVP重试延迟已写入 ${ms}ms（${result.path}），通用键 acm-pvp-retry-ms 同步`, 'API配置管理器');
        else toastr.info(`已写通用键 acm-pvp-retry-ms=${ms} / window.__ACM_PVP_RETRY_MS__，PVP侧需读该键${result.candidates > 1 ? '（多个疑似PVP设置，未敢乱写）' : '（未找到PVP设置键）'}`, 'API配置管理器');
    });

    // 删除配置
    $(document).on('click.acmApp', '.api-config-delete', function() {
        const index = parseInt($(this).data('index'));
        deleteConfig(index);
    });

    // 回车保存配置
    $(document).on('keypress.acmApp', '#api-config-name, #api-config-url, #api-config-reverse-proxy, #api-config-proxy-password', function(e) {
        if (e.which === 13) {
            saveNewConfig();
        }
    });
}

// 扩展初始化函数
async function initExtension() {
    initSettings();
    await createUI();
    bindEvents();
    updateFormBySource($('#api-config-source').val());
    let stashVal = extension_settings[MODULE_NAME].clipboardStash || '';
    if (!stashVal) { try { stashVal = localStorage.getItem('acm-clipboard-stash') || ''; } catch (e) {} }
    $('#api-config-stash').val(stashVal);
    renderKeyRows([]);
    refreshGroupOptions();
    renderSnapshots();
    renderKeySnapshots();
    renderConfigList();
    acmRefreshTimer = setInterval(() => {
        // 只在有冷却倒计时时才重绘列表，空闲不整表重建（防滚动跳位/按钮闪）
        const hasCooldown = extension_settings[MODULE_NAME].configs.some(c => getConfigKeys(c).some(k => k.cooldownStartAt));
        if (hasCooldown && $('#api-config-list').is(':visible')) renderConfigList();
    }, 60000);

    // 不再启动时自动查更新（拖慢加载且弹窗打扰），手动点更新按钮查
    // fixed.10：上次更新后刷新仍是旧版，明确提示重装路径，不让 sir 猜
    try {
        const pending = localStorage.getItem('acm-pending-update-version');
        if (pending) {
            localStorage.removeItem('acm-pending-update-version');
            if (compareVersions(pending, EXTENSION_INFO.version) > 0) {
                toastr.warning(`更新后仍是 v${EXTENSION_INFO.version}（目标 v${pending}），扩展目录与远程脱节。请卸载本插件（不清数据）后用 ${EXTENSION_INFO.repository} 重装。`, 'API配置管理器', { timeOut: 20000 });
            }
        }
    } catch (e) { /* localStorage 不可用不阻塞 */ }
}

// 加载壳热更接口：mount 挂主体，unmount 干净拆旧实例（面板 DOM/委托监听/定时器）
let acmMounted = false;
export const ACM_VERSION = EXTENSION_INFO.version;
export async function mount() {
    if (acmMounted) return;
    acmMounted = true;
    try {
        await initExtension();
    } catch (e) {
        acmMounted = false;
        throw e;
    }
}
export function unmount() {
    acmMounted = false;
    if (acmRefreshTimer) { clearInterval(acmRefreshTimer); acmRefreshTimer = null; }
    $(document).off('.acmApp');
    $('.api_config_settings').remove();
}
