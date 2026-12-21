import { extension_settings, renderExtensionTemplateAsync } from '../../../../../scripts/extensions.js';
import { eventSource, event_types, saveSettingsDebounced, getRequestHeaders } from '../../../../../script.js';
import { SECRET_KEYS, writeSecret, findSecret, readSecretState, secret_state } from '../../../../../scripts/secrets.js';

// Import rotateSecret if available (added in newer SillyTavern versions)
let rotateSecret = null;
try {
    const secretsModule = await import('../../../../../scripts/secrets.js');
    rotateSecret = secretsModule.rotateSecret || null;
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
    version: '1.3.1-fixed.4',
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
    clipboardStash: '' // 剪切板暂存，持久保存，断网刷新不丢
};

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

// 获取模型后暂存的全量列表（不进配置，只有 pin 的进）
let fetchedModels = [];

function renderModelPicker() {
    const kw = ($('#api-config-model-search').val() || '').trim().toLowerCase();
    const pinned = parseModels($('#api-config-model').val());
    // 已 pin（收藏模型）默认排最先，未 pin 在后
    const list = fetchedModels.filter(m => !kw || m.toLowerCase().includes(kw))
        .sort((a, b) => (pinned.includes(b) ? 1 : 0) - (pinned.includes(a) ? 1 : 0));
    const box = $('#api-config-model-list');
    if (!list.length) { box.html('<small>没有匹配的模型</small>'); return; }
    box.html(list.map(m => {
        const isPinned = pinned.includes(m);
        return `<div class="api-config-model-row"><span class="api-config-model-row-name">${escHtml(m)}</span><button class="menu_button api-config-model-pin${isPinned ? ' pinned' : ''}" data-model="${escHtml(m)}">${isPinned ? '★ 已Pin' : '☆ Pin'}</button></div>`;
    }).join(''));
}

// 编辑状态
let editingIndex = -1;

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
    const probeId = secrets.find(s => s?.id)?.id;
    if (!probeId) return null;
    const probeValue = await findSecret(key, probeId);
    if (!probeValue) return null;

    // 并行查，避免逐个串行请求拖慢切换
    const values = await Promise.all(secrets.filter(x => x?.id).map(async x => [x.id, await findSecret(key, x.id)]));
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

async function setSourceSecretIfProvided(source, configName, value, config) {
    const normalized = normalizeSource(source);
    const secretKey = SOURCE_SECRET_KEYS[normalized];
    if (!secretKey || !value) return;

    const label = `ACM: ${configName || getSourceLabel(normalized)}`;

    if (!secret_state || Object.keys(secret_state).length === 0) {
        await readSecretState();
    }

    const knownId =
        (config?.secretIds && typeof config.secretIds === 'object' && config.secretIds[secretKey]) ||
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
async function applyConfig(config, modelOverride) {
    try {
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

        // 通过secrets系统设置密钥（仅在配置里填写了key时覆盖/激活）
        await setSourceSecretIfProvided(source, config.name, config.key, config);

        config.lastUsedAt = Date.now();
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

        // 监听连接状态变化，连接成功后立即设置模型
        if (chosenModel) {
            waitForConnectionAndSetModel(chosenModel, config.name, source);
        }

    } catch (error) {
        console.error('应用配置时出错:', error);
        toastr.error(`应用配置失败: ${error.message}`, 'API配置管理器');
    }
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
    const apiKey = $('#api-config-key').val().trim();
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

        const response = await fetch(modelsUrl, { method: 'GET', headers, cache: 'no-cache' });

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
            const models = data.data.sort((a, b) => a.id.localeCompare(b.id));
            fetchedModels = models.map(m => m.id);
            $('#api-config-model-search').val('');
            renderModelPicker();
            $('#api-config-model-picker').show();
            toastr.success(`已获取到 ${models.length} 个可用模型，搜索过滤后点 Pin 收藏到本配置`, 'API配置管理器');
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

// 保存新配置（从用户输入）
async function saveNewConfig() {
    const name = $('#api-config-name').val().trim();
    const group = $('#api-config-group').val().trim();
    const source = normalizeSource($('#api-config-source').val());

    const customUrl = $('#api-config-url').val().trim();
    const key = $('#api-config-key').val().trim();
    const reverseProxy = $('#api-config-reverse-proxy').val().trim();
    const proxyPassword = $('#api-config-proxy-password').val().trim();
    const models = parseModels($('#api-config-model').val());
    const model = models[0] || '';
    const note = $('#api-config-note').val().trim();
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
        note: note || undefined,
        favorite: favorite || undefined,
        secretId: undefined,
        secretIds: undefined,
    };

    if (editingIndex >= 0) {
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

        extension_settings[MODULE_NAME].configs[editingIndex] = config;
        toastr.success(`已更新配置: ${name}`, 'API配置管理器');
        editingIndex = -1; // 重置编辑状态
        $('#api-config-save').text('保存配置'); // 重置按钮文本
        $('#api-config-cancel').hide(); // 隐藏取消按钮
    } else {
        // 检查是否已存在同名配置
        const existingIndex = extension_settings[MODULE_NAME].configs.findIndex(c => c.name === name);

        if (existingIndex >= 0) {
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
    $('#api-config-key').val('');
    $('#api-config-reverse-proxy').val('');
    $('#api-config-proxy-password').val('');
    $('#api-config-model').val('');
    $('#api-config-note').val('');
    $('#api-config-favorite').prop('checked', false);
    $('#api-config-model-picker').hide();
    updateFormBySource($('#api-config-source').val());
    refreshGroupOptions();
    renderConfigList();
    if (applyAfterSave) {
        await applyConfig(config);
    }
}

function updateFormBySource(sourceValue) {
    const source = normalizeSource(sourceValue);

    const $customUrl = $('#api-config-url');
    const $apiKey = $('#api-config-key');
    const $reverseProxy = $('#api-config-reverse-proxy');
    const $proxyPassword = $('#api-config-proxy-password');
    const $fetchModels = $('#api-config-fetch-models');
    const $hint = $('#api-config-source-hint');

    if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
        $customUrl.show().attr('placeholder', 'Custom API URL (例如: https://api.openai.com/v1)');
        $apiKey.show().attr('placeholder', 'Custom API密钥 (可选)');
        $reverseProxy.hide();
        $proxyPassword.hide();
        $fetchModels.prop('disabled', false);
        $hint.text('Custom：使用OpenAI兼容接口（可用于反代OpenAI兼容服务）。');
    } else if (source === CHAT_COMPLETION_SOURCES.MAKERSUITE) {
        $customUrl.hide();
        $apiKey.show().attr('placeholder', 'Google AI Studio API Key (可选；不填则使用酒馆已保存的密钥)');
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
async function updateExtension() {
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
        if (result.isUpToDate) {
            toastr.info(`已是最新版本 v${EXTENSION_INFO.version}`, 'API配置管理器');
        } else {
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

// 检查扩展版本状态：先问服务端 git 是否落后，再比远程 manifest 版本号
async function checkExtensionStatus() {
    const { folderName, isGlobal } = await resolveSelfExtension();
    try {
        const response = await fetch('/api/extensions/version', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ extensionName: folderName, global: isGlobal }),
        });
        if (response.ok) {
            const result = await response.json();
            if (typeof result.isUpToDate === 'boolean' && !result.isUpToDate) {
                return { hasUpdate: true, currentVersion: EXTENSION_INFO.version, remoteUrl: result.remoteUrl };
            }
            if (result.isUpToDate) {
                // git 已最新就不用再查 manifest
                return { hasUpdate: false, currentVersion: EXTENSION_INFO.version, remoteUrl: result.remoteUrl };
            }
        }
    } catch (error) {
        console.warn('服务端版本检查失败，改查远程 manifest', error);
    }
    return await checkForUpdates();
}

// 检查并提示更新
async function checkAndPromptUpdate() {
    try {
        const updateInfo = await checkExtensionStatus();

        if (updateInfo.hasUpdate) {
            const message = `发现新版本可用\n\n是否立即更新？`;

            if (confirm(message)) {
                await updateExtension();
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
function deleteConfig(index) {
    const config = extension_settings[MODULE_NAME].configs[index];
    if (confirm(`确定要删除配置 "${config.name}" 吗？`)) {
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
    const existing = [...new Set(extension_settings[MODULE_NAME].configs.map(c => c.group).filter(Boolean))];
    const all = [...new Set([...existing, ...GROUP_TEMPLATES])];
    dl.html(all.map(g => `<option value="${escHtml(g)}"></option>`).join(''));
}

// 站点检测：直连 /models，不写 secrets
async function checkConfigHealth(index) {
    const config = extension_settings[MODULE_NAME].configs[index];
    if (!config) return;
    const source = normalizeSource(config.source);
    let modelsUrl, headers = {};
    if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
        const base = String(config.customUrl || config.url || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
        if (!base) { config.health = { status: 'unknown', checkedAt: Date.now(), detail: '无URL' }; }
        else {
            modelsUrl = base.endsWith('/models') ? base : `${base}/models`;
            if (config.key) headers['Authorization'] = `Bearer ${config.key}`;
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
            else if (resp.status === 401 || resp.status === 403) config.health = { status: 'unknown', checkedAt: Date.now(), detail: `HTTP ${resp.status} 密钥/权限` };
            else config.health = { status: 'dead', checkedAt: Date.now(), detail: `HTTP ${resp.status}` };
        } catch (e) {
            // 超时判死；TypeError 多为跨域拦截，判未知不误杀
            config.health = e.name === 'AbortError'
                ? { status: 'dead', checkedAt: Date.now(), detail: '超时' }
                : { status: 'unknown', checkedAt: Date.now(), detail: '跨域/网络' };
        } finally { clearTimeout(timer); }
    }
    saveSettingsDebounced();
    renderConfigList();
    return config.health;
}

async function checkAllHealth() {
    const btn = $('#api-config-check-all');
    btn.prop('disabled', true).text('检测中...');
    try {
        for (let i = 0; i < extension_settings[MODULE_NAME].configs.length; i++) {
            await checkConfigHealth(i);
        }
        toastr.success('全部检测完成', 'API配置管理器');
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
    keys.forEach(k => { html += `<div class="api-config-stash-row"><span class="api-config-stash-val">${escHtml(k)}</span><button class="menu_button api-config-stash-fill" data-target="#api-config-key" data-val="${escHtml(k)}">填Key</button></div>`; });
    box.html(html);
}


function buildConfigItem(config, index) {
    const sourceLabel = getSourceLabel(config.source);
    const models = getConfigModels(config);
    const modelButtons = models.length > 1
        ? `<div class="api-config-model-btns">${models.map((m, i) => `<button class="menu_button api-config-apply-model" data-index="${index}" data-model="${escHtml(m)}" title="用此模型应用（url+key 不变）">模型${i + 1} · ${escHtml(m)}</button>`).join('')}</div>`
        : '';
    return $(`
        <div class="api-config-item">
            <div class="api-config-info">
                <div class="api-config-name">
                    ${config.favorite ? '★ ' : ''}${escHtml(config.name)}
                    <span class="api-config-source-tag">${escHtml(sourceLabel)}</span>
                    ${healthBadge(config)}
                </div>
                ${config.note ? `<div class="api-config-note">${escHtml(config.note)}</div>` : ''}
                ${models.length ? `<div class="api-config-model">${models.length > 1 ? '模型: ' : '首选模型: '}${escHtml(models.join(' / '))}</div>` : '<div class="api-config-no-model">未设置模型</div>'}
                ${modelButtons}
                ${config.lastUsedAt ? `<div class="api-config-lastused">最近使用 ${fmtTime(config.lastUsedAt)}</div>` : ''}
            </div>
            <div class="api-config-actions">
                <button class="menu_button api-config-fav" data-index="${index}" title="收藏/取消收藏">${config.favorite ? '★' : '☆'}</button>
                <button class="menu_button api-config-check" data-index="${index}">检测</button>
                <button class="menu_button api-config-apply" data-index="${index}">应用</button>
                <button class="menu_button api-config-edit" data-index="${index}">编辑</button>
                <button class="menu_button api-config-delete" data-index="${index}">删除</button>
            </div>
        </div>
    `);
}

// 渲染配置列表
function renderConfigList() {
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
    $('#api-config-key').val(config.key || '');
    $('#api-config-reverse-proxy').val(config.reverseProxy || '');
    $('#api-config-proxy-password').val(config.proxyPassword || '');
    $('#api-config-model').val(getConfigModels(config).join(', '));
    $('#api-config-note').val(config.note || '');
    $('#api-config-favorite').prop('checked', !!config.favorite);

    // 隐藏模型选择下拉框
    $('#api-config-model-picker').hide();

    // 设置编辑模式
    editingIndex = index;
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
    editingIndex = -1;
    $('#api-config-save').text('保存配置');
    $('#api-config-cancel').hide(); // 隐藏取消按钮

    // 清空表单
    $('#api-config-name').val('');
    $('#api-config-group').val('');
    $('#api-config-url').val('');
    $('#api-config-key').val('');
    $('#api-config-reverse-proxy').val('');
    $('#api-config-proxy-password').val('');
    $('#api-config-model').val('');
    $('#api-config-note').val('');
    $('#api-config-favorite').prop('checked', false);
    $('#api-config-model-picker').hide();
    updateFormBySource($('#api-config-source').val());

    toastr.info('已取消编辑，切换到新建配置模式', 'API配置管理器');
}

// 创建UI
async function createUI() {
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
                                <button id="api-config-update" class="menu_button api-config-update-btn" title="只更新本插件（不用 Update all），更新完刷新页面生效">
                                    <i class="fa-solid fa-download"></i> 更新本插件
                                </button>
                            </div>
                        </div>
                        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                    </div>
                    <div class="inline-drawer-content">
                        <div class="api-config-section">
                            <h4>剪切板暂存</h4>
                            <textarea id="api-config-stash" class="text_pole" rows="4" placeholder="把 DC 复制的整段粘这里，自动认 url 和 key；人工加码的在这里手动选字。内容持久保存，断网刷新不丢。"></textarea>
                            <div class="flex-container flexGap5" style="flex-wrap:wrap;">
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
                                <input type="text" id="api-config-group" list="api-config-group-list" placeholder="分组：下拉选已有/模板，或打新名" class="text_pole"><datalist id="api-config-group-list"></datalist>
                                <select id="api-config-source" class="text_pole">
                                    <option value="${CHAT_COMPLETION_SOURCES.CUSTOM}">Custom (OpenAI兼容)</option>
                                    <option value="${CHAT_COMPLETION_SOURCES.MAKERSUITE}">Google AI Studio</option>
                                </select>
                                <input type="text" id="api-config-url" placeholder="Custom API URL (例如: https://api.openai.com/v1)" class="text_pole">
                                <input type="password" id="api-config-key" placeholder="API密钥 (可选)" class="text_pole">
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
                                <small>获取模型后搜索过滤，点 Pin 收藏到本配置；只 Pin 的显示在卡片上，未 Pin 的不占卡片。</small>
                                <input type="text" id="api-config-note" placeholder="站点备注小字 (可选，例如: RPM5/新鲜鸡蛋/易死)" class="text_pole">
                                <label class="checkbox_label"><input type="checkbox" id="api-config-favorite"> 收藏（置顶收纳区）</label>
                                <label class="checkbox_label"><input type="checkbox" id="api-config-apply-after-save" checked> 保存后立即应用（切换URL+key并连接）</label>
                                <div class="flex-container flexGap5 button-container">
                                    <button id="api-config-save" class="menu_button">保存配置</button>
                                    <button id="api-config-cancel" class="menu_button" style="display: none;">❌ 取消</button>
                                </div>
                            </div>
                            <small id="api-config-source-hint">Custom：使用OpenAI兼容接口（可用于反代OpenAI兼容服务）。</small>
                        </div>
                        <div class="api-config-section">
                            <h4>已保存的配置</h4>
                            <button id="api-config-check-all" class="menu_button">检测全部站点</button>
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
    $(document).on('click', '#api-config-save', saveNewConfig);

    // 取消编辑配置
    $(document).on('click', '#api-config-cancel', cancelEditConfig);

    // 获取模型列表
    $(document).on('click', '#api-config-fetch-models', fetchAvailableModels);

    // 切换来源（更新表单展示）
    $(document).on('change', '#api-config-source', function () {
        updateFormBySource($(this).val());
    });

    // 分组折叠/展开
    $(document).on('click', '.api-config-group-header', function() {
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

    // 更新扩展
    $(document).on('click', '#api-config-update', async function(e) {
        // 阻止事件冒泡，避免触发父元素的展开折叠
        e.stopPropagation();
        e.preventDefault();

        const button = $('#api-config-update');
        const originalHtml = button.html();
        button.html('<i class="fa-solid fa-spinner fa-spin"></i> 检查中...').prop('disabled', true);
        try {
            const updateInfo = await checkExtensionStatus();

            if (updateInfo.hasUpdate) {
                const message = `发现新版本${updateInfo.remoteVersion ? ' v' + updateInfo.remoteVersion : ''}（当前 v${updateInfo.currentVersion}）\n\n只更新本插件，是否立即更新？`;

                if (confirm(message)) {
                    button.html(originalHtml).prop('disabled', false);
                    await updateExtension();
                    return;
                }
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
    $(document).on('input', '#api-config-model-search', renderModelPicker);
    // Pin/取消 Pin：只 pin 的进上方模型框并显示在卡片
    $(document).on('click', '.api-config-model-pin', function() {
        const model = $(this).data('model');
        let pinned = parseModels($('#api-config-model').val());
        pinned = pinned.includes(model) ? pinned.filter(m => m !== model) : [...pinned, model];
        $('#api-config-model').val(pinned.join(', '));
        renderModelPicker();
    });

    // 应用配置
    $(document).on('click', '.api-config-apply', async function() {
        const index = parseInt($(this).data('index'));
        const config = extension_settings[MODULE_NAME].configs[index];
        await applyConfig(config);
    });

    // 多模型：点模型按钮用该模型应用，url+key 不变
    $(document).on('click', '.api-config-apply-model', async function() {
        const index = parseInt($(this).data('index'));
        const config = extension_settings[MODULE_NAME].configs[index];
        await applyConfig(config, $(this).data('model'));
    });

    // 编辑配置
    $(document).on('click', '.api-config-edit', function() {
        const index = parseInt($(this).data('index'));
        editConfig(index);
    });

    // 收藏切换
    $(document).on('click', '.api-config-fav', function() {
        const index = parseInt($(this).data('index'));
        const config = extension_settings[MODULE_NAME].configs[index];
        config.favorite = config.favorite ? undefined : true;
        saveSettingsDebounced();
        renderConfigList();
    });

    // 单个检测
    $(document).on('click', '.api-config-check', async function() {
        const index = parseInt($(this).data('index'));
        $(this).prop('disabled', true).text('检测中');
        await checkConfigHealth(index);
    });

    $(document).on('click', '#api-config-check-all', checkAllHealth);

    // 剪切板暂存：持久保存
    $(document).on('input', '#api-config-stash', function() {
        extension_settings[MODULE_NAME].clipboardStash = $(this).val();
        try { localStorage.setItem('acm-clipboard-stash', $(this).val()); } catch (e) {}
        saveSettingsDebounced();
    });
    $(document).on('click', '#api-config-stash-extract', renderStashExtract);
    $(document).on('click', '.api-config-stash-fill', function() {
        $($(this).data('target')).val($(this).data('val')).trigger('input');
        toastr.success('已填入', 'API配置管理器');
    });
    $(document).on('click', '#api-config-stash-sel-url, #api-config-stash-sel-key', function() {
        const ta = document.getElementById('api-config-stash');
        const sel = ta.value.substring(ta.selectionStart, ta.selectionEnd).trim();
        if (!sel) { toastr.warning('先在暂存框里选中文字', 'API配置管理器'); return; }
        const target = this.id.endsWith('url') ? '#api-config-url' : '#api-config-key';
        $(target).val(sel).trigger('input');
        toastr.success('已填入选中文字', 'API配置管理器');
    });
    $(document).on('click', '#api-config-stash-clear', function() {
        $('#api-config-stash').val('');
        $('#api-config-stash-result').empty();
        extension_settings[MODULE_NAME].clipboardStash = '';
        try { localStorage.removeItem('acm-clipboard-stash'); } catch (e) {}
        saveSettingsDebounced();
    });

    // 删除配置
    $(document).on('click', '.api-config-delete', function() {
        const index = parseInt($(this).data('index'));
        deleteConfig(index);
    });

    // 回车保存配置
    $(document).on('keypress', '#api-config-name, #api-config-url, #api-config-key, #api-config-reverse-proxy, #api-config-proxy-password, #api-config-model', function(e) {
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
    refreshGroupOptions();
    renderConfigList();

    // 不再启动时自动查更新（拖慢加载且弹窗打扰），手动点更新按钮查
}

// SillyTavern扩展初始化
jQuery(async () => {
    // 检查是否被禁用
    if (extension_settings.disabledExtensions.includes(MODULE_NAME)) {
        return;
    }

    await initExtension();
});
