// API配置管理器加载壳（fixed.11 起）
// 薄壳只干一件事：从本仓库 GitHub raw 拉最新主体 app.js + style.css，
// 免刷新热更重载（猫窝卡带/Fate&Weave 同款路子）；拉不到回退本地缓存，
// 缓存也没有就用扩展目录内置 app.js。远程地址写死本仓库，不接受任意 URL。
import { extension_settings } from '../../../../../scripts/extensions.js';

const MODULE_NAME = 'api-config-manager';
const LOADER_VERSION = '1.3.1-fixed.13';
const RAW_BASE = 'https://raw.githubusercontent.com/nekomuse97/api-config-manager-fixed/main/';
const CACHE_KEY = 'acm-hot-cache-v1';
const STYLE_ID = 'acm-hot-style';

let currentApp = null;   // 当前挂着的主体模块 { mount, unmount, ACM_VERSION }
let currentSource = '';  // remote / cache / bundled
let hotBusy = false;

// 主体里的相对 import（../../../../../scripts/...）在 Blob 模块里解不了，
// 拉下来后按加载壳自身位置改写成绝对 URL 再执行。
function rewriteImports(code) {
    const stRoot = new URL('../../../../../', import.meta.url);
    return code.replace(/(['"])(\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/)([^'"]+)\1/g,
        (m, quote, _dots, rest) => quote + new URL(rest, stRoot).href + quote);
}

async function importFromText(code) {
    const blobUrl = URL.createObjectURL(new Blob([rewriteImports(code)], { type: 'text/javascript' }));
    try {
        return await import(blobUrl);
    } finally {
        URL.revokeObjectURL(blobUrl);
    }
}

function applyHotCss(cssText) {
    document.getElementById(STYLE_ID)?.remove();
    if (!cssText) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = cssText;
    document.head.appendChild(style);
}

function readCache() {
    try {
        const raw = localStorage.getItem(CACHE_KEY);
        const cache = raw ? JSON.parse(raw) : null;
        return cache && typeof cache.app === 'string' && cache.app.length > 1000 ? cache : null;
    } catch (e) { return null; }
}

function writeCache(version, app, css) {
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ version, app, css: css || '', time: Date.now() }));
    } catch (e) { /* 存不下不阻塞，断网回退内置版 */ }
}

function compareLoaderVersions(a, b) {
    const pa = String(a || '').split(/[^0-9]+/).filter(Boolean).map(Number);
    const pb = String(b || '').split(/[^0-9]+/).filter(Boolean).map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
}
async function fetchRemote() {
    const bust = `?t=${Date.now()}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000); // raw 挂住不拖死面板启动，超时走缓存/内置
    let appResp, cssResp, manifestResp;
    try {
        [appResp, cssResp, manifestResp] = await Promise.all([
            fetch(`${RAW_BASE}app.js${bust}`, { cache: 'no-store', signal: ctrl.signal }),
            fetch(`${RAW_BASE}style.css${bust}`, { cache: 'no-store', signal: ctrl.signal }),
            fetch(`${RAW_BASE}manifest.json${bust}`, { cache: 'no-store', signal: ctrl.signal }),
        ]);
    } finally { clearTimeout(timer); }
    if (!appResp.ok) throw new Error(`app.js HTTP ${appResp.status}`);
    const app = await appResp.text();
    if (!app.includes('ACM_VERSION')) throw new Error('远程主体不完整，已拒绝');
    if (!cssResp.ok) throw new Error(`style.css HTTP ${cssResp.status}，拒绝新旧样式混搭`);
    const css = await cssResp.text();
    let version = '';
    if (manifestResp.ok) {
        try { version = (await manifestResp.json()).version || ''; } catch (e) { /* 版本号拿不到不阻塞 */ }
    }
    return { app, css, version };
}

// 挂新主体：先拆旧实例（面板/监听/定时器），新版挂失败由调用方回滚
async function mountApp(appModule, cssText, source) {
    if (currentApp?.unmount) {
        try { currentApp.unmount(); } catch (e) { console.warn('[ACM] 旧主体拆卸异常', e); }
    }
    applyHotCss(cssText);
    await appModule.mount();
    currentApp = appModule;
    currentSource = source;
    globalThis.__ACM_LOADED_VERSION__ = appModule.ACM_VERSION || '';
    globalThis.__ACM_LOADED_SOURCE__ = source;
}

async function loadBundled() {
    const appModule = await import('./app.js');
    await mountApp(appModule, '', 'bundled');
    return appModule.ACM_VERSION || LOADER_VERSION;
}

async function loadFromCache(cache) {
    const appModule = await importFromText(cache.app);
    await mountApp(appModule, cache.css, 'cache');
    return appModule.ACM_VERSION || cache.version || '';
}

// 启动加载：远程优先 → 本地缓存 → 内置副本，任一层挂失败自动降一层
async function loadInitial() {
    try {
        const remote = await fetchRemote();
        const cached = readCache();
        // 远程回滚/缓存更新时不降级：缓存版本更高就用缓存
        if (cached && remote.version && compareLoaderVersions(cached.version, remote.version) > 0) {
            const version = await loadFromCache(cached);
            console.log(`[ACM] 远程 v${remote.version} 低于缓存 v${cached.version}，主体已加载 v${version}（本地缓存）`);
            return;
        }
        const appModule = await importFromText(remote.app);
        await mountApp(appModule, remote.css, 'remote');
        writeCache(remote.version || appModule.ACM_VERSION, remote.app, remote.css);
        console.log(`[ACM] 热更主体已加载 v${appModule.ACM_VERSION}（远程）`);
        return;
    } catch (e) {
        console.warn('[ACM] 远程主体拉取/挂载失败，试本地缓存', e);
    }
    const cache = readCache();
    if (cache) {
        try {
            const version = await loadFromCache(cache);
            console.log(`[ACM] 主体已加载 v${version}（本地缓存）`);
            return;
        } catch (e) {
            console.warn('[ACM] 本地缓存主体挂载失败，退内置副本', e);
        }
    }
    const version = await loadBundled();
    console.log(`[ACM] 主体已加载 v${version}（内置副本）`);
}

// 面板「热更新」按钮入口：拉远程最新主体免刷新重载；失败保持当前版不动
async function hotUpdate() {
    if (hotBusy) return;
    hotBusy = true;
    const prevVersion = currentApp?.ACM_VERSION || '';
    try {
        toastr.info('正在拉取最新主体代码…', 'API配置管理器');
        const remote = await fetchRemote();
        const appModule = await importFromText(remote.app);
        await mountApp(appModule, remote.css, 'remote');
        writeCache(remote.version || appModule.ACM_VERSION, remote.app, remote.css);
        const nowVersion = appModule.ACM_VERSION || remote.version;
        toastr.success(
            nowVersion === prevVersion
                ? `已是最新 v${nowVersion}，主体已热重载`
                : `热更新完成 v${prevVersion} → v${nowVersion}，免刷新已生效`,
            'API配置管理器');
    } catch (e) {
        console.error('[ACM] 热更新失败', e);
        // 新版挂到一半失败时旧面板可能已被拆，尽量把缓存/内置版挂回来
        if (!document.querySelector('.api_config_settings')) {
            try {
                const cache = readCache();
                if (cache) await loadFromCache(cache);
                else await loadBundled();
            } catch (e2) { console.error('[ACM] 回滚挂载也失败', e2); }
        }
        toastr.error(`热更新失败（${e.message}），当前 v${prevVersion} 继续用，稍后再点`, 'API配置管理器', { timeOut: 10000 });
    } finally {
        hotBusy = false;
    }
}

globalThis.__ACM_HOT_UPDATE__ = hotUpdate;
globalThis.__ACM_LOADER_VERSION__ = LOADER_VERSION;

jQuery(async () => {
    if (extension_settings.disabledExtensions?.includes(MODULE_NAME)) return;
    try {
        await loadInitial();
    } catch (e) {
        console.error('[ACM] 主体加载全层失败', e);
        toastr.error(`API配置管理器加载失败：${e.message}`, 'API配置管理器', { timeOut: 15000 });
    }
});
