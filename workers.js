/**
 * Cloudflare Workers 图床 · v10.0
 *
 * v10.0 相比 v9.1 的变化：
 *  - 上传：key 增加随机段避免并发同名覆盖；解析前先看 Content-Length；
 *          增加魔数（文件头）校验，拒绝「改后缀/改 MIME」的伪造文件
 *  - 对象：写入 customMetadata.name 保存原始文件名，列表直接回显；
 *          新增 /api/rename（只改展示名，key 与直链保持不变）
 *  - 下载：/file/<key>?download=1 以附件形式下载，并带正确的 UTF-8 文件名
 *  - 安全：HTML 增加 CSP 等安全响应头；/api/status 未登录时不再回显用户名；
 *          429 响应补 Retry-After
 *  - 其他：HEAD 请求不再返回正文；支持按需查询对象元数据
 *
 * v9.x 的变化：
 *  - 鉴权：随机会话 token（64 位 hex）+ 服务端会话表 + 30 天过期 + 登出吊销
 *  - 口令：加盐 SHA-256 存储，旧明文配置在首次登录时自动升级
 *  - 限流：同一 IP 连续失败 5 次锁定 15 分钟
 *  - 上传：MIME 白名单 + 20MB 上限 + 文件名净化
 *  - 列表：游标分页，不再被 1000 条上限截断
 *  - 安全：/file/ 加 nosniff，SVG 加 CSP 沙箱；API 响应 no-store
 *  - 前端：见 ui.js（自建设计系统，无 Tailwind / Font Awesome 依赖）
 */

import PAGE_HTML from './ui.js';

const CONFIG_FILE = '.sys_config.json';
const SETTINGS_FILE = '.sys_settings.json';
const TURNSTILE_OFF_KEY = '.sys_turnstile_off';
const SESSION_PREFIX = '.session_';
const THROTTLE_PREFIX = '.throttle_';
const DIAG_PREFIX = '.diag_';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_DELETE_KEYS = 200;
const MAX_NAME_LENGTH = 120;
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LIST_PAGE_SIZE = 1000;

// 自检端点按 IP 限流，避免被当成放大器的探测接口
const DIAG_MAX_CALLS = 10;
const DIAG_WINDOW_MS = 15 * 60 * 1000;

// siteverify 里代表「密钥本身有问题」的错误码 —— 请求方再努力也没用
const CONFIG_ERROR_CODES = ['missing-input-secret', 'invalid-input-secret', 'bad-request'];

// Cloudflare 侧故障：不是请求方能左右的，同样应当放行 + 告警，而不是把用户挡在门外
const REMOTE_FAILURE_CODES = ['network-error', 'internal-error'];

// 「非请求方原因」的完整集合 —— 探针分支与 token 分支共用同一份，避免两处判断逻辑漂移
const NON_REQUESTOR_CODES = CONFIG_ERROR_CODES.concat(REMOTE_FAILURE_CODES);

const TURNSTILE_HINTS = {
  'missing-input-response': '没有拿到验证 token：组件可能没渲染成功，或页面用的是旧配置。请强制刷新页面后重试。',
  'invalid-input-response': 'token 校验失败：最常见的原因是 Site Key 与 Secret Key 来自两个不同的 widget，请核对两把密钥是否同源。',
  'timeout-or-duplicate': 'token 已过期（有效期 300 秒）或被重复使用，请重新完成一次验证。',
  'missing-input-secret': '服务端没有配置 Secret Key。',
  'invalid-input-secret': 'Secret Key 无效，可能复制不完整，或与 Site Key 填反了。',
  'bad-request': '请求格式错误，Secret Key 可能填写不完整。',
  'internal-error': 'Cloudflare 验证服务内部故障，请稍后重试。',
  'network-error': '无法连接 Cloudflare 验证服务。',
};

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
  ico: 'image/x-icon', svg: 'image/svg+xml',
};
const ALLOWED_MIME = Object.values(MIME_BY_EXT);

// 页面级安全响应头。Vue 的完整版需要编译模板（new Function），所以必须保留 unsafe-eval；
// 脚本来源限定为自身 + Vue 的两个 CDN 回退源 + Cloudflare Turnstile。
const HTML_HEADERS = {
  'Content-Type': 'text/html;charset=UTF-8',
  'Cache-Control': 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://challenges.cloudflare.com https://*.cloudflare.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' https://challenges.cloudflare.com https://*.cloudflare.com",
    "frame-src https://challenges.cloudflare.com https://*.cloudflare.com",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '),
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith('/file/')) return serveFile(request, env, url);
    if (path.startsWith('/api/')) return handleApi(request, env, url);

    return new Response(request.method === 'HEAD' ? null : PAGE_HTML, { headers: HTML_HEADERS });
  },
};

/* ------------------------------------------------------------------ 静态文件 */

async function serveFile(request, env, url) {
  let key = '';
  try {
    key = decodeURIComponent(url.pathname.slice('/file/'.length));
  } catch (e) {
    return new Response('Bad request', { status: 400 });
  }
  if (!key || isInternalKey(key)) return new Response('Forbidden', { status: 403 });

  const object = await env.BUCKET.get(key);
  if (!object) return new Response('Not found', { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Accept-Ranges', 'bytes');

  // 展示名来自对象元数据，取不到时从 key 推导（兼容 v9.x 老对象）
  const fileName = displayNameFromKey(key, object.customMetadata);

  // ?download=1 → 附件下载；默认 inline，避免浏览器把图片当文件下载
  const asAttachment = url.searchParams.has('download');
  headers.set(
    'Content-Disposition',
    (asAttachment ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeRFC5987(fileName)
  );

  // SVG 可以内嵌脚本，用 CSP 沙箱隔离，避免存储型 XSS
  const type = String(headers.get('Content-Type') || '');
  if (type.indexOf('svg') !== -1) {
    headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  }
  if (request.method === 'HEAD') return new Response(null, { headers });
  return new Response(object.body, { headers });
}

/* ------------------------------------------------------------------ API 路由 */

async function handleApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (method === 'OPTIONS') return new Response(null, { status: 204 });

  try {
    if (path === '/api/status' && method === 'GET') return await apiStatus(request, env);
    if (path === '/api/setup' && method === 'POST') return await apiSetup(request, env);
    if (path === '/api/login' && method === 'POST') return await apiLogin(request, env);
    if (path === '/api/logout' && method === 'POST') return await apiLogout(request, env);

    // 这两个必须公开：登录页要用，且「正因为配错而登不进去」的人也要能用
    if (path === '/api/turnstile/config' && method === 'GET') return await apiTurnstileConfig(env);
    if (path === '/api/turnstile/diagnose' && method === 'GET') return await apiTurnstileDiagnose(request, env);

    const session = await getSession(request, env);
    if (!session) return json({ error: '登录已过期，请重新登录', code: 'unauthorized' }, 401);

    if (path === '/api/settings' && method === 'GET') return await apiGetSettings(env);
    if (path === '/api/settings' && method === 'POST') return await apiUpdateSettings(request, env);
    if (path === '/api/list' && method === 'GET') return await apiList(env, url);
    if (path === '/api/upload' && method === 'POST') return await apiUpload(request, env);
    if (path === '/api/rename' && method === 'POST') return await apiRename(request, env);
    if (path === '/api/delete' && method === 'POST') return await apiDelete(request, env);
    if (path === '/api/password' && method === 'POST') return await apiPassword(request, env, session);

    return json({ error: '接口不存在' }, 404);
  } catch (err) {
    return json({ error: '服务器内部错误', message: String((err && err.message) || err) }, 500);
  }
}

async function apiStatus(request, env) {
  const config = await readConfig(env);
  if (!config) return json({ setup: false, authed: false });
  const session = await getSession(request, env);
  // 未登录时不回显用户名，避免把管理员账号暴露给任何访问者
  return json({ setup: true, authed: Boolean(session), username: session ? config.username : '' });
}

async function apiSetup(request, env) {
  if (await readConfig(env)) return json({ error: '系统已完成初始化' }, 403);

  const body = await safeJson(request);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const invalid = validateCredentials(username, password);
  if (invalid) return json({ error: invalid }, 400);

  await writeConfig(env, await makeConfig(username, password));
  const token = await createSession(env, username);
  return json({ success: true, token, username });
}

async function apiLogin(request, env) {
  const config = await readConfig(env);
  if (!config) return json({ error: '系统尚未初始化' }, 400);

  const ip = clientIp(request);
  const record = await readThrottle(env, ip);
  if (record && record.until > Date.now()) {
    const wait = Math.ceil((record.until - Date.now()) / 1000);
    return json(
      { error: '尝试次数过多，请 ' + Math.ceil(wait / 60) + ' 分钟后再试', retryAfter: wait },
      429,
      { 'Retry-After': String(wait) }
    );
  }

  const body = await safeJson(request);

  // 顺序很重要：先查限流，再过人机验证，最后才比对口令。
  // 反过来的话，攻击者能用「不带 token 的请求」反复触发探针，把验证服务当放大器。
  const turnstile = await resolveTurnstileConfig(env);
  let warning = '';
  if (turnstile.enabled) {
    const verdict = await adjudicateTurnstile(
      String(body.cfToken || ''), turnstile.secretKey, turnstile.mode, ip, body.cfError
    );
    if (!verdict.pass) {
      // 验证失败也要计入限流
      const after = await bumpThrottle(env, ip);
      if (after.until > Date.now()) {
        const wait = Math.ceil((after.until - Date.now()) / 1000);
        return json({ error: '连续失败次数过多，已临时锁定 15 分钟', retryAfter: wait }, 429, { 'Retry-After': String(wait) });
      }
      return json({
        error: '人机验证未通过',
        codes: verdict.codes,
        hint: hintForCodes(verdict.codes),
      }, 403);
    }
    warning = verdict.warning;
  }

  const username = String(body.username || '');
  const password = String(body.password || '');
  const matched = safeEqual(username, config.username) && (await verifyPassword(config, password));

  if (!matched) {
    const after = await bumpThrottle(env, ip);
    if (after.until > Date.now()) {
      const wait = Math.ceil((after.until - Date.now()) / 1000);
      return json(
        { error: '连续失败次数过多，已临时锁定 15 分钟', retryAfter: wait },
        429,
        { 'Retry-After': String(wait) }
      );
    }
    const left = Math.max(0, LOGIN_MAX_FAILS - after.count);
    return json({ error: '用户名或密码错误，还可尝试 ' + left + ' 次' }, 401);
  }

  await clearThrottle(env, ip);
  // 兼容 v8.x 的明文配置：登录成功后自动升级为加盐哈希
  if (!config.hash) await writeConfig(env, await makeConfig(config.username, password));

  const token = await createSession(env, config.username);
  return json({ success: true, token: token, username: config.username, warning: warning });
}

async function apiLogout(request, env) {
  const raw = String(request.headers.get('Authorization') || '').trim();
  if (isTokenShaped(raw)) await env.BUCKET.delete(SESSION_PREFIX + raw).catch(function () {});
  return json({ success: true });
}

async function apiList(env, url) {
  let cursor = url.searchParams.get('cursor') || undefined;
  const files = [];
  let truncated = false;
  let guard = 0;

  // 正常情况下一次 list 即可；仅当整页都被内部 key 占满时继续翻页，避免出现空列表
  do {
    const options = { limit: LIST_PAGE_SIZE, include: ['customMetadata'] };
    if (cursor) options.cursor = cursor;

    const result = await env.BUCKET.list(options);
    for (const item of result.objects) {
      if (isInternalKey(item.key)) continue;
      files.push({
        key: item.key,
        name: displayNameFromKey(item.key, item.customMetadata),
        size: item.size,
        uploaded: toIso(item.uploaded),
      });
    }
    truncated = Boolean(result.truncated);
    cursor = truncated ? result.cursor : undefined;
    guard++;
  } while (truncated && files.length === 0 && guard < 5);

  return json({ files: files, cursor: truncated ? cursor : null });
}

async function apiUpload(request, env) {
  // 解析 multipart 之前先用 Content-Length 挡掉明显超限的请求，避免白读一遍 20MB+
  const declaredLength = Number(request.headers.get('Content-Length') || 0);
  if (declaredLength > MAX_UPLOAD_BYTES + 1024 * 1024) {
    return json({ error: '文件超过 ' + Math.round(MAX_UPLOAD_BYTES / 1024 / 1024) + 'MB 上限' }, 413);
  }

  let form;
  try {
    form = await request.formData();
  } catch (e) {
    return json({ error: '请求体格式错误，需要 multipart/form-data' }, 400);
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') return json({ error: '没有收到文件' }, 400);

  const size = Number(file.size || 0);
  if (size <= 0) return json({ error: '文件内容为空' }, 400);
  if (size > MAX_UPLOAD_BYTES) {
    return json({ error: '文件超过 ' + Math.round(MAX_UPLOAD_BYTES / 1024 / 1024) + 'MB 上限' }, 413);
  }

  const type = detectType(file);
  if (!type) return json({ error: '不支持的文件类型，仅允许常见图片格式' }, 415);

  // 魔数校验：拒绝把任意文件改个后缀 / 改个 MIME 就传上来
  const mismatch = await checkFileSignature(file, type);
  if (mismatch) return json({ error: mismatch }, 415);

  const originalName = rawFileName(file.name);
  const key = makeObjectKey(file.name);
  await env.BUCKET.put(key, file, {
    httpMetadata: { contentType: type },
    customMetadata: { name: encodeURIComponent(originalName) },
  });

  return json({
    success: true,
    file: { key: key, name: originalName, size: size, uploaded: new Date().toISOString() },
  });
}

async function apiRename(request, env) {
  const body = await safeJson(request);
  const key = String(body.key || '');
  const input = String(body.name || '').trim();

  if (!key || isInternalKey(key)) return json({ error: '对象不存在' }, 400);
  if (!input) return json({ error: '请输入新的文件名' }, 400);
  if (input.length > MAX_NAME_LENGTH) {
    return json({ error: '文件名过长（最多 ' + MAX_NAME_LENGTH + ' 个字符）' }, 400);
  }
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(input)) {
    return json({ error: '文件名不能包含 \\ / : * ? " < > | 等字符' }, 400);
  }

  const object = await env.BUCKET.get(key);
  if (!object) return json({ error: '对象不存在或已被删除' }, 404);

  // 新名字没写扩展名时自动补上旧扩展名；写了就校验是否仍在白名单内
  const oldName = displayNameFromKey(key, object.customMetadata);
  const oldExt = extOf(oldName);
  let finalName = input;
  if (!extOf(finalName) && oldExt && MIME_BY_EXT[oldExt]) finalName = finalName + '.' + oldExt;
  const newExt = extOf(finalName);
  if (newExt && !MIME_BY_EXT[newExt]) {
    return json({ error: '不支持的图片扩展名：.' + newExt + '（支持 ' + Object.keys(MIME_BY_EXT).join(' / ') + '）' }, 400);
  }

  // 只改元数据里的展示名，key 不变 → 已经发出的直链不会失效
  const buffer = await object.arrayBuffer();
  await env.BUCKET.put(key, buffer, {
    httpMetadata: object.httpMetadata,
    customMetadata: Object.assign({}, object.customMetadata, { name: encodeURIComponent(finalName) }),
  });

  return json({ success: true, key: key, name: finalName });
}

async function apiDelete(request, env) {
  const body = await safeJson(request);
  let keys = Array.isArray(body.keys) ? body.keys : (body.key ? [body.key] : []);
  keys = keys.filter(function (k) { return typeof k === 'string' && k && !isInternalKey(k); });

  if (!keys.length) return json({ error: '没有可删除的对象' }, 400);
  if (keys.length > MAX_DELETE_KEYS) return json({ error: '单次最多删除 ' + MAX_DELETE_KEYS + ' 个对象' }, 400);

  await env.BUCKET.delete(keys);
  return json({ success: true, deleted: keys.length });
}

async function apiPassword(request, env, session) {
  const config = await readConfig(env);
  if (!config) return json({ error: '系统尚未初始化' }, 400);

  const body = await safeJson(request);
  if (!(await verifyPassword(config, String(body.currentPassword || '')))) {
    return json({ error: '当前密码不正确' }, 400);
  }

  const username = String(body.username || config.username).trim();
  const password = String(body.password || '');
  const invalid = validateCredentials(username, password);
  if (invalid) return json({ error: invalid }, 400);

  await writeConfig(env, await makeConfig(username, password));

  // 改密后吊销其它设备上的会话
  let revoked = 0;
  try {
    const list = await env.BUCKET.list({ prefix: SESSION_PREFIX, limit: 1000 });
    const stale = list.objects
      .map(function (o) { return o.key; })
      .filter(function (k) { return k !== SESSION_PREFIX + session.token; });
    if (stale.length) {
      await env.BUCKET.delete(stale);
      revoked = stale.length;
    }
  } catch (e) { /* 吊销失败不影响改密结果 */ }

  return json({ success: true, revoked: revoked });
}

/* ------------------------------------------------------------------ 鉴权 */

async function readConfig(env) {
  const object = await env.BUCKET.get(CONFIG_FILE);
  if (!object) return null;
  try {
    return await object.json();
  } catch (e) {
    return null;
  }
}

function writeConfig(env, config) {
  return env.BUCKET.put(CONFIG_FILE, JSON.stringify(config), {
    httpMetadata: { contentType: 'application/json' },
  });
}

async function makeConfig(username, password) {
  const salt = randomHex(16);
  return {
    version: 2,
    username: username,
    salt: salt,
    hash: await sha256Hex(salt + ':' + password),
    createdAt: Date.now(),
  };
}

async function verifyPassword(config, password) {
  if (!config) return false;
  if (config.hash && config.salt) {
    return safeEqual(await sha256Hex(config.salt + ':' + password), config.hash);
  }
  if (typeof config.password === 'string') return safeEqual(config.password, password);
  return false;
}

async function createSession(env, username) {
  const token = randomHex(32);
  await env.BUCKET.put(
    SESSION_PREFIX + token,
    JSON.stringify({ u: username, exp: Date.now() + SESSION_TTL_MS }),
    { httpMetadata: { contentType: 'application/json' } }
  );
  return token;
}

async function getSession(request, env) {
  const raw = String(request.headers.get('Authorization') || '').trim();
  if (!isTokenShaped(raw)) return null;

  const object = await env.BUCKET.get(SESSION_PREFIX + raw);
  if (!object) return null;

  let payload = null;
  try {
    payload = await object.json();
  } catch (e) {
    return null;
  }
  if (!payload || typeof payload.exp !== 'number' || payload.exp < Date.now()) {
    await env.BUCKET.delete(SESSION_PREFIX + raw).catch(function () {});
    return null;
  }
  return { token: raw, username: payload.u, exp: payload.exp };
}

function isTokenShaped(value) {
  return /^[0-9a-f]{64}$/.test(String(value || ''));
}

function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('x-forwarded-for') || 'unknown';
}

async function readThrottle(env, ip) {
  const object = await env.BUCKET.get(THROTTLE_PREFIX + ip);
  if (!object) return null;
  try {
    const value = await object.json();
    return value && typeof value === 'object' ? value : null;
  } catch (e) {
    return null;
  }
}

async function bumpThrottle(env, ip) {
  const record = (await readThrottle(env, ip)) || { count: 0, until: 0 };
  if (record.until && record.until < Date.now()) {
    record.count = 0;
    record.until = 0;
  }
  record.count = Number(record.count || 0) + 1;
  if (record.count >= LOGIN_MAX_FAILS) record.until = Date.now() + LOGIN_LOCK_MS;
  await env.BUCKET.put(THROTTLE_PREFIX + ip, JSON.stringify(record), {
    httpMetadata: { contentType: 'application/json' },
  });
  return record;
}

function clearThrottle(env, ip) {
  return env.BUCKET.delete(THROTTLE_PREFIX + ip).catch(function () {});
}

/* ------------------------------------------------------------------ 设置与人机验证 */

async function readJson(env, key) {
  const object = await env.BUCKET.get(key);
  if (!object) return null;
  try {
    const value = await object.json();
    return value && typeof value === 'object' ? value : null;
  } catch (e) {
    return null;
  }
}

function putJson(env, key, value) {
  return env.BUCKET.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: 'application/json' },
  });
}

function readSettings(env) {
  return readJson(env, SETTINGS_FILE).then(function (value) { return value || {}; });
}

function writeSettings(env, settings) {
  // 剔除运行时内部标记，避免被展开后持久化成永久脏字段
  const clean = Object.assign({}, settings || {});
  delete clean.__turnstileOff;
  return putJson(env, SETTINGS_FILE, clean);
}

async function isTurnstileForceOff(env) {
  const object = await env.BUCKET.get(TURNSTILE_OFF_KEY);
  if (!object) return false;
  let text = '';
  try {
    text = String(await object.text()).trim();
  } catch (e) {
    return false;
  }
  return text !== '' && text !== '0';
}

/**
 * 人机验证配置的唯一出口。任何地方都不要再手写一遍「两把密钥是否都填了」的判断，
 * 否则破窗开关会在某些路径上失效（登录页渲染过一个加载不出来的组件）。
 *
 * 回退顺序：应用内设置 → 环境变量 → 未配置
 */
async function resolveTurnstileConfig(env) {
  const settings = await readSettings(env);
  const forceOff = await isTurnstileForceOff(env);
  const mode = settings.turnstileMode === 'lenient' ? 'lenient' : 'strict';

  const site = String(settings.turnstileSiteKey || '').trim();
  const secret = String(settings.turnstileSecretKey || '').trim();
  if (site && secret) {
    return { enabled: !forceOff, siteKey: site, secretKey: secret, mode: mode, source: 'settings', forceOff: forceOff };
  }

  const envSite = String(env.TURNSTILE_SITE_KEY || '').trim();
  const envSecret = String(env.TURNSTILE_SECRET_KEY || '').trim();
  if (envSite && envSecret) {
    return { enabled: !forceOff, siteKey: envSite, secretKey: envSecret, mode: mode, source: 'env', forceOff: forceOff };
  }

  return { enabled: false, siteKey: site || envSite, secretKey: '', mode: mode, source: 'none', forceOff: forceOff };
}

async function callSiteVerify(secretKey, token, ip) {
  const form = new FormData();
  form.append('secret', secretKey);
  form.append('response', token || '');
  if (ip && ip !== 'unknown') form.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form,
  });
  try {
    return await res.json();
  } catch (e) {
    return { success: false, 'error-codes': ['bad-request'] };
  }
}

/**
 * 用「探针 token」区分两种情况：
 *  - 密钥坏了 / Cloudflare 侧故障（非请求方原因）→ configError = true，可以放行
 *  - 用户没做验证（请求方原因）→ configError = false，照常拦截
 * 探针只反映密钥自身的有效性与远端可用性，与请求方是谁无关，所以放行条件无法被攻击者制造。
 */
async function verifyTurnstile(token, secretKey, ip) {
  if (!secretKey) return { ok: true, codes: [], configError: false };

  if (!token) {
    try {
      const probe = await callSiteVerify(secretKey, 'XXXX.DUMMY.TOKEN.XXXX', ip);
      const codes = Array.isArray(probe['error-codes']) ? probe['error-codes'] : [];
      // 探针返回 internal-error / network-error 说明远端挂了，与请求方无关 → 同样放行
      const broken = codes.some(function (c) { return NON_REQUESTOR_CODES.indexOf(c) !== -1; });
      return {
        ok: false,
        codes: broken ? codes : ['missing-input-response'],
        configError: broken,
      };
    } catch (e) {
      return { ok: false, codes: ['network-error'], configError: true };
    }
  }

  try {
    const out = await callSiteVerify(secretKey, token, ip);
    const codes = Array.isArray(out['error-codes']) ? out['error-codes'] : [];
    const ok = Boolean(out.success);
    const configError = !ok && codes.some(function (c) {
      return NON_REQUESTOR_CODES.indexOf(c) !== -1;
    });
    return { ok: ok, codes: codes, configError: configError };
  } catch (e) {
    return { ok: false, codes: ['network-error'], configError: true };
  }
}

function hintForCodes(codes) {
  const list = Array.isArray(codes) ? codes : [];
  for (const code of list) {
    if (TURNSTILE_HINTS[code]) return TURNSTILE_HINTS[code];
  }
  return '人机验证未通过，请重新完成验证后重试。';
}

function buildTurnstileWarning(result, mode) {
  const list = Array.isArray(result.codes) ? result.codes : [];
  // 注意：展示用字符串与判定用数组必须分开命名，否则 join 之后再调 some 会抛 TypeError
  const codes = list.join(', ') || 'unknown';
  if (list.indexOf('network-error') !== -1 || list.indexOf('internal-error') !== -1) {
    return '人机验证服务暂时不可达，本次登录已放行（错误码：' + codes + '）。请稍后重试或检查网络。';
  }
  if (mode === 'lenient') {
    return '当前为人机验证宽松模式，校验失败已放行（错误码：' + codes + '）。建议排查配置后切回严格模式。';
  }
  return '人机验证密钥配置有误，本次登录已放行（错误码：' + codes + '）。请到设置页检查两把密钥是否来自同一个 widget。';
}

async function adjudicateTurnstile(token, secretKey, mode, ip, clientError) {
  // 客户端上报的错误码只写日志，绝不参与放行判断（那是请求体里可以随便伪造的字段）
  if (clientError) console.log('[turnstile] 客户端错误码: ' + String(clientError).slice(0, 32));

  const result = await verifyTurnstile(token, secretKey, ip);
  if (result.ok) return { pass: true, warning: '', codes: [] };
  if (!result.configError && mode !== 'lenient') {
    return { pass: false, warning: '', codes: result.codes };
  }
  return { pass: true, warning: buildTurnstileWarning(result, mode), codes: result.codes };
}

function maskKey(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (s.length <= 12) return '••••••••';
  return s.slice(0, 6) + '••••••••' + s.slice(-4);
}

async function bumpDiagCounter(env, ip) {
  const key = DIAG_PREFIX + ip;
  const now = Date.now();
  const record = (await readJson(env, key)) || { count: 0, resetAt: 0 };
  if (!record.resetAt || record.resetAt < now) {
    record.count = 0;
    record.resetAt = now + DIAG_WINDOW_MS;
  }
  record.count = Number(record.count || 0) + 1;
  await putJson(env, key, record);
  return record;
}

/* ------------------------------------------------------------------ 人机验证相关接口 */

/** 公开接口：登录页据此决定是否渲染验证组件。只回显 Site Key（本就是公开值）。 */
async function apiTurnstileConfig(env) {
  const cfg = await resolveTurnstileConfig(env);
  return json({
    enabled: cfg.enabled,
    siteKey: cfg.enabled ? cfg.siteKey : '',
    mode: cfg.mode,
    source: cfg.source,
    forceOff: cfg.forceOff,
  });
}

/** 公开接口：给「正因为配错而登不进去」的人用，所以不能加在登录墙后面。 */
async function apiTurnstileDiagnose(request, env) {
  const ip = clientIp(request);
  const record = await bumpDiagCounter(env, ip);
  if (record.count > DIAG_MAX_CALLS) {
    return json({ error: '自检请求过于频繁，请 15 分钟后再试' }, 429);
  }

  const cfg = await resolveTurnstileConfig(env);
  const host = new URL(request.url).host;

  const out = {
    domain: host,
    source: cfg.source,
    forceOff: cfg.forceOff,
    enabled: cfg.enabled,
    mode: cfg.mode,
    siteKeyMasked: maskKey(cfg.siteKey),
    secretKeyMasked: maskKey(cfg.secretKey),
    secretKeyValid: null,
    codes: [],
    conclusion: '',
    hints: [],
  };

  if (cfg.forceOff) {
    out.conclusion = 'emergency-off';
    out.hints.push('人机验证已被破窗开关关闭。删除 R2 桶中的 ' + TURNSTILE_OFF_KEY + ' 对象即可恢复。');
    return json(out);
  }

  if (!cfg.siteKey || !cfg.secretKey) {
    out.conclusion = 'not-configured';
    out.hints.push('尚未配置 Site Key / Secret Key，登录页不会显示人机验证。可在设置页填写，或改用环境变量。');
    return json(out);
  }

  let probe;
  try {
    probe = await callSiteVerify(cfg.secretKey, 'XXXX.DUMMY.TOKEN.XXXX', ip);
  } catch (e) {
    probe = { 'error-codes': ['network-error'] };
  }
  const codes = Array.isArray(probe['error-codes']) ? probe['error-codes'] : [];
  out.codes = codes;

  if (codes.some(function (c) { return CONFIG_ERROR_CODES.indexOf(c) !== -1; })) {
    out.secretKeyValid = false;
    out.conclusion = 'secret-invalid';
    out.hints.push(hintForCodes(codes));
    out.hints.push('常见原因：Secret Key 复制不完整，或与 Site Key 填反了。');
    return json(out);
  }

  if (codes.indexOf('network-error') !== -1 || codes.indexOf('internal-error') !== -1) {
    out.conclusion = 'unreachable';
    out.hints.push('无法连接 Cloudflare 验证服务。此时登录会放行并给出告警，不会把管理员锁在门外。');
    return json(out);
  }

  out.secretKeyValid = true;
  out.conclusion = 'secret-ok';
  out.hints.push('Secret Key 有效。若登录页仍看不到验证框，请检查该 widget 的 Hostname Management 是否包含 ' + host
    + '（*.workers.dev 需要显式填写，通配符无效）。');
  out.hints.push('若验证框显示 Troubleshoot，请核对 Site Key 与 Secret Key 是否来自同一个 widget。');
  return json(out);
}

async function apiGetSettings(env) {
  const settings = await readSettings(env);          // 用原始设置，不合并破窗标记
  const cfg = await resolveTurnstileConfig(env);
  const secret = String(settings.turnstileSecretKey || '').trim();

  return json({
    turnstileSiteKey: String(settings.turnstileSiteKey || '').trim(),
    turnstileSecretKeySet: Boolean(secret),
    turnstileSecretKeyMasked: maskKey(secret),
    turnstileMode: cfg.mode,
    source: cfg.source,
    enabled: cfg.enabled,
    forceOff: cfg.forceOff,
    envFallback: {
      siteKeySet: Boolean(String(env.TURNSTILE_SITE_KEY || '').trim()),
      secretKeySet: Boolean(String(env.TURNSTILE_SECRET_KEY || '').trim()),
    },
  });
}

async function apiUpdateSettings(request, env) {
  const body = await safeJson(request);
  const settings = await readSettings(env);

  const currentSite = String(settings.turnstileSiteKey || '').trim();
  const currentSecret = String(settings.turnstileSecretKey || '').trim();

  // 字段不传 = 不修改；显式传空串 = 清空
  const site = body.siteKey === undefined ? currentSite : String(body.siteKey || '').trim();
  const secret = body.secretKey === undefined ? currentSecret : String(body.secretKey || '').trim();

  if ((site && !secret) || (!site && secret)) {
    return json({ error: 'Site Key 与 Secret Key 必须同时配置或同时清空。若要清空请点「清空」按钮。' }, 400);
  }

  if (site) {
    const pattern = /^0x[0-9A-Za-z_-]{10,}$/;
    if (!pattern.test(site) || !pattern.test(secret)) {
      return json({ error: '密钥格式看起来不对：Turnstile 密钥通常以 0x 开头且较长，请检查是否复制完整' }, 400);
    }
    if (site === secret) {
      return json({ error: 'Site Key 与 Secret Key 不能相同，可能把两个值填反或填成同一个了' }, 400);
    }
  }

  settings.turnstileSiteKey = site;
  settings.turnstileSecretKey = secret;
  if (body.mode === 'lenient' || body.mode === 'strict') settings.turnstileMode = body.mode;
  await writeSettings(env, settings);

  const cfg = await resolveTurnstileConfig(env);
  return json({ success: true, enabled: cfg.enabled, source: cfg.source, mode: cfg.mode });
}

/* ------------------------------------------------------------------ 工具 */

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return toHex(new Uint8Array(digest));
}

function randomHex(byteLength) {
  return toHex(crypto.getRandomValues(new Uint8Array(byteLength)));
}

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function validateCredentials(username, password) {
  if (username.length < 2 || username.length > 32) return '用户名需为 2-32 个字符';
  if (password.length < 6) return '密码至少 6 位';
  if (password.length > 128) return '密码过长';
  return null;
}

function isInternalKey(key) {
  // 所有内部对象都以点号开头（.sys_config.json / .sys_settings.json /
  // .sys_turnstile_off / .session_* / .throttle_* / .diag_*），
  // 而上传的文件名在净化阶段已被去掉前导点，不会误伤。
  return String(key).charAt(0) === '.';
}

function detectType(file) {
  const declared = String(file.type || '').toLowerCase();
  if (ALLOWED_MIME.indexOf(declared) !== -1) return declared;
  const name = String(file.name || '').toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot < 0) return null;
  return MIME_BY_EXT[name.slice(dot + 1)] || null;
}

function sanitizeName(name) {
  let base = String(name || '');
  const slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
  if (slash >= 0) base = base.slice(slash + 1);
  base = base
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, '_')
    .replace(/^[._]+/, '');

  if (base.length > 120) {
    const dot = base.lastIndexOf('.');
    if (dot > 0 && base.length - dot <= 12) {
      base = base.slice(0, 120 - (base.length - dot)) + base.slice(dot);
    } else {
      base = base.slice(0, 120);
    }
  }
  return base || 'image_' + Date.now();
}

/** 只取文件名部分并去掉控制字符（用于展示名，不参与生成 key） */
function rawFileName(name) {
  let base = String(name || '');
  const slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
  if (slash >= 0) base = base.slice(slash + 1);
  base = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return base.slice(0, MAX_NAME_LENGTH) || 'image';
}

function makeObjectKey(originalName) {
  // 时间戳保证按上传时间有序；随机段避免同一毫秒内并发上传同名文件互相覆盖
  return Date.now() + '_' + randomHex(3) + '_' + sanitizeName(originalName);
}

function extOf(name) {
  const s = String(name || '');
  const dot = s.lastIndexOf('.');
  if (dot < 0 || dot === s.length - 1) return '';
  return s.slice(dot + 1).toLowerCase();
}

/** 从 key 还原文件名，兼容 v9.x 的「时间戳_名字」与 v10 的「时间戳_随机_名字」 */
function nameFromKey(key) {
  const s = String(key || '');
  return s.replace(/^\d+_(?:[0-9a-f]{6}_)?/, '') || s;
}

function displayNameFromKey(key, meta) {
  if (meta && typeof meta.name === 'string' && meta.name) {
    try { return decodeURIComponent(meta.name); } catch (e) { /* 元数据损坏时回退到 key */ }
  }
  return nameFromKey(key);
}

/** RFC 5987：Content-Disposition 的 filename* 需要百分号编码，并转义 attr-char 之外的分隔符 */
function encodeRFC5987(value) {
  return encodeURIComponent(String(value || 'image'))
    .replace(/['()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); });
}

/**
 * 魔数（文件头）校验：MIME 与扩展名都是客户端可伪造的，只有文件头相对可靠。
 * 返回 null 表示通过，返回字符串表示拒绝原因。
 */
async function checkFileSignature(file, type) {
  let bytes;
  try {
    bytes = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  } catch (e) {
    return null; // 读不到头部就放行，避免因运行时差异误伤正常上传
  }
  if (!bytes.length) return '文件内容为空';

  const starts = function (sig, offset) {
    const at = offset || 0;
    if (bytes.length < at + sig.length) return false;
    for (let i = 0; i < sig.length; i++) if (bytes[at + i] !== sig[i]) return false;
    return true;
  };
  const ascii = function (offset, length) {
    let out = '';
    const end = Math.min(bytes.length, offset + length);
    for (let i = offset; i < end; i++) out += String.fromCharCode(bytes[i]);
    return out;
  };

  if (type === 'image/jpeg') return starts([0xff, 0xd8, 0xff]) ? null : '文件内容不是有效的 JPEG 图片';
  if (type === 'image/png') {
    return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) ? null : '文件内容不是有效的 PNG 图片';
  }
  if (type === 'image/gif') {
    const head = ascii(0, 6);
    return (head === 'GIF87a' || head === 'GIF89a') ? null : '文件内容不是有效的 GIF 图片';
  }
  if (type === 'image/webp') {
    return (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') ? null : '文件内容不是有效的 WebP 图片';
  }
  if (type === 'image/bmp') return ascii(0, 2) === 'BM' ? null : '文件内容不是有效的 BMP 图片';
  if (type === 'image/x-icon') {
    const ok = starts([0x00, 0x00, 0x01, 0x00]) || starts([0x00, 0x00, 0x02, 0x00]);
    return ok ? null : '文件内容不是有效的 ICO 图片';
  }
  if (type === 'image/avif') {
    if (ascii(4, 4) !== 'ftyp') return '文件内容不是有效的 AVIF 图片';
    const brand = ascii(8, 64);
    return /avif|avis|mif1|msf1/.test(brand) ? null : '文件内容不是有效的 AVIF 图片';
  }
  if (type === 'image/svg+xml') {
    let head = '';
    try {
      head = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '').trim().toLowerCase();
    } catch (e) {
      return '文件内容不是有效的 SVG 图片';
    }
    const looksSvg = head.startsWith('<svg')
      || ((head.startsWith('<?xml') || head.startsWith('<!--') || head.startsWith('<!doctype svg'))
        && head.indexOf('<svg') !== -1);
    return looksSvg ? null : '文件内容不是有效的 SVG 图片';
  }
  return null;
}

function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  return String(value);
}

async function safeJson(request) {
  try {
    const value = await request.json();
    return value && typeof value === 'object' ? value : {};
  } catch (e) {
    return {};
  }
}

function json(data, status, extraHeaders) {
  const headers = {
    'Content-Type': 'application/json;charset=UTF-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: headers,
  });
}
