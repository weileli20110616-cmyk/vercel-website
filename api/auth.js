import { getStore } from "../lib/store.js";
import crypto from "node:crypto";
import nodemailer from "nodemailer";

const STORE_NAME = "xiaoyao-auth";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ADMIN_EMAIL = "3977251707@qq.com";
const ADMIN_SALT = "480781734bb66a80bd6a4e1d9a2cd544";
const ADMIN_HASH = "55b0505968167dba04f49e2cd0e36dbe3f348fb96728b2415d19c2a8ec01320d4db32cf583d969fe8a1e3745e76cd2ca8eda00de186b883bbef478f5ae21e6ae";

const MAX_DRIVE_FILE_BYTES = 2.5 * 1024 * 1024; // 2.5 MB
const MAX_DRIVE_FILES = 50;
const RESET_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const REG_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const CODE_COOLDOWN_MS = 60 * 1000; // 60s rate limit

function jsonResp(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function verifyPassword(password, salt, expectedHex) {
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

function getUserKey(email) {
  return `user/${sha256(email)}`;
}
function getSettingsKey(email) {
  return `settings/${sha256(email)}`;
}
function getSessionKey(token) {
  return `session/${sha256(token)}`;
}
function getResetKey(email) {
  return `reset/${sha256(email)}`;
}
function getRegCodeKey(email) {
  return `regcode/${sha256(email)}`;
}

function extractToken(req) {
  const auth = req.headers.get("authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function isAdminEmail(email) {
  return String(email || "").trim().toLowerCase() === ADMIN_EMAIL;
}

async function getUserIndex(store) {
  const list = await store.get("users/index", { type: "json" });
  return Array.isArray(list) ? list : [];
}

async function saveUserIndex(store, list) {
  await store.setJSON("users/index", list);
}

async function ensureAdmin(store) {
  const adminKey = getUserKey(ADMIN_EMAIL);
  let admin = await store.get(adminKey, { type: "json" });
  if (!admin) {
    admin = {
      email: ADMIN_EMAIL,
      salt: ADMIN_SALT,
      hash: ADMIN_HASH,
      role: "admin",
      banned: false,
      createdAt: Date.now()
    };
    await store.setJSON(adminKey, admin);
  } else if (admin.role !== "admin") {
    admin.role = "admin";
    admin.banned = false;
    await store.setJSON(adminKey, admin);
  }
  const index = await getUserIndex(store);
  if (!index.includes(ADMIN_EMAIL)) {
    index.unshift(ADMIN_EMAIL);
    await saveUserIndex(store, index);
  }
  return admin;
}

async function requireSession(store, req) {
  const token = extractToken(req);
  if (!token) return { error: jsonResp(401, { ok: false, error: "请先登录" }) };
  const session = await store.get(getSessionKey(token), { type: "json" });
  if (!session || !session.email) {
    return { error: jsonResp(401, { ok: false, error: "登录已失效，请重新登录" }) };
  }
  const user = await store.get(getUserKey(session.email), { type: "json" });
  if (!user) {
    await store.delete(getSessionKey(token));
    return { error: jsonResp(401, { ok: false, error: "账号不存在，请重新登录" }) };
  }
  if (user.banned && !isAdminEmail(user.email)) {
    await store.delete(getSessionKey(token));
    return { error: jsonResp(403, { ok: false, error: "该账号已被管理员封禁，无法访问。" }) };
  }
  return {
    token,
    user,
    email: user.email,
    isAdmin: isAdminEmail(user.email) || user.role === "admin"
  };
}

function sanitizeSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const keysIn = src.apiKeys && typeof src.apiKeys === "object" ? src.apiKeys : {};
  return {
    apiKeys: {
      deepseek: String(keysIn.deepseek || "").trim().slice(0, 512),
      openai: String(keysIn.openai || "").trim().slice(0, 512),
      codex: String(keysIn.codex || "").trim().slice(0, 512),
      gemini: String(keysIn.gemini || "").trim().slice(0, 512),
      custom: String(keysIn.custom || "").trim().slice(0, 512)
    },
    customBaseUrl: String(src.customBaseUrl || "").trim().slice(0, 512),
    customModel: String(src.customModel || "").trim().slice(0, 128),
    provider: String(src.provider || "deepseek").trim().slice(0, 32),
    model: String(src.model || "deepseek-chat").trim().slice(0, 128),
    temperature: Number.isFinite(Number(src.temperature)) ? Math.min(2, Math.max(0, Number(src.temperature))) : 0.85,
    updatedAt: Date.now()
  };
}

async function getAnnouncement(store) {
  const ann = await store.get("site/announcement", { type: "json" });
  return ann || {
    title: "欢迎来到逍遥不是逍遥王4323的工具站",
    content: "每日更新通知将在这里展示。管理员可在「管理后台」随时修改公告内容。",
    updatedAt: Date.now(),
    updatedBy: ADMIN_EMAIL
  };
}

async function getMessages(store) {
  const list = await store.get("messages/index", { type: "json" });
  return Array.isArray(list) ? list : [];
}

async function getDriveIndex(store) {
  const list = await store.get("drive/index", { type: "json" });
  return Array.isArray(list) ? list : [];
}

export default async (req) => {
  const store = getStore({ name: STORE_NAME, consistency: "strong" });
  await ensureAdmin(store);

  // GET: 外链直链下载（无需登录头，凭 shareToken 校验）
  if (req.method === "GET") {
    const url = new URL(req.url);
    if (url.searchParams.get("action") === "file") {
      const id = String(url.searchParams.get("id") || "").trim();
      const k = String(url.searchParams.get("k") || "").trim();
      const inline = url.searchParams.get("inline") === "1";
      if (!id || !k) {
        return new Response("缺少文件参数", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      const list = await getDriveIndex(store);
      const meta = list.find((f) => f.id === id);
      if (!meta || !meta.shareToken) {
        return new Response("文件不存在或外链已失效", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      const a = Buffer.from(k);
      const b = Buffer.from(String(meta.shareToken));
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return new Response("无权访问该外链（校验失败）", { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      const rec = await store.get(`drive/file/${id}`, { type: "json" });
      if (!rec || !rec.dataBase64) {
        return new Response("文件内容不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      const buf = Buffer.from(rec.dataBase64, "base64");
      const safeName = encodeURIComponent(rec.name || meta.name || "file");
      const disp = inline ? "inline" : "attachment";
      return new Response(buf, {
        status: 200,
        headers: {
          "Content-Type": rec.mime || meta.mime || "application/octet-stream",
          "Content-Disposition": `${disp}; filename*=UTF-8''${safeName}`,
          "Content-Length": String(buf.length),
          "Cache-Control": "no-store"
        }
      });
    }

    const auth = await requireSession(store, req);
    if (auth.error) return auth.error;
    const resp = {
      ok: true,
      email: auth.email,
      isAdmin: auth.isAdmin
    };
    if (url.searchParams.get("include") === "settings") {
      resp.settings = (await store.get(getSettingsKey(auth.email), { type: "json" })) || null;
      resp.announcement = await getAnnouncement(store);
    }
    return jsonResp(200, resp);
  }

  if (req.method !== "POST") {
    return jsonResp(405, { ok: false, error: "Method Not Allowed" });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResp(400, { ok: false, error: "请求格式错误" });
  }

  const action = String(body.action || "").trim();

  // ===== 退出登录 =====
  if (action === "logout") {
    const token = extractToken(req);
    if (token) await store.delete(getSessionKey(token));
    return jsonResp(200, { ok: true });
  }

  // ===== 忘记密码：发送邮箱验证码（通过 QQ 邮箱 SMTP） =====
  if (action === "send_reset_code") {
    const email = String(body.email || "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) {
      return jsonResp(400, { ok: false, error: "请输入有效的邮箱地址。" });
    }
    const user = await store.get(getUserKey(email), { type: "json" });
    if (!user) {
      return jsonResp(404, { ok: false, error: "该邮箱尚未注册。" });
    }
    const qqUser = (process.env.QQ_MAIL_USER || ADMIN_EMAIL).trim();
    const qqPass = (process.env.QQ_MAIL_PASS || "").trim();
    if (!qqPass) {
      return jsonResp(503, {
        ok: false,
        error: "暂未配置 QQ 邮箱授权码（QQ_MAIL_PASS）。请管理员在 Vercel 环境变量中添加后再试。"
      });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(12).toString("hex");
    await store.setJSON(getResetKey(email), {
      salt,
      codeHash: sha256(`${salt}:${code}`),
      expiresAt: Date.now() + RESET_CODE_TTL_MS
    });

    try {
      const transporter = nodemailer.createTransport({
        host: "smtp.qq.com",
        port: 465,
        secure: true,
        auth: {
          user: qqUser,
          pass: qqPass
        }
      });
      await transporter.sendMail({
        from: `"逍遥工具站" <${qqUser}>`,
        to: email,
        subject: "【逍遥工具站】重置密码验证码",
        html: `<div style="font-family:sans-serif;line-height:1.7;">
          <p>你好，</p>
          <p>你正在申请重置「逍遥不是逍遥王4323的工具站」账号密码，验证码为：</p>
          <p style="font-size:26px;font-weight:700;letter-spacing:4px;color:#38bdf8;">${code}</p>
          <p>验证码 10 分钟内有效。如果不是本人操作，请忽略此邮件。</p>
        </div>`
      });
      return jsonResp(200, { ok: true, message: "验证码已发送到你的邮箱，10 分钟内有效。" });
    } catch (e) {
      return jsonResp(502, { ok: false, error: `QQ 邮箱发送失败：${String(e && e.message || e).slice(0, 120)}` });
    }
  }

  // ===== 忘记密码：校验验证码并重置密码 =====
  if (action === "reset_password") {
    const email = String(body.email || "").trim().toLowerCase();
    const code = String(body.code || "").trim();
    const newPassword = String(body.newPassword || "");

    if (!EMAIL_RE.test(email)) return jsonResp(400, { ok: false, error: "请输入有效的邮箱地址。" });
    if (!/^\d{6}$/.test(code)) return jsonResp(400, { ok: false, error: "请输入 6 位数字验证码。" });
    if (newPassword.length < 6) return jsonResp(400, { ok: false, error: "新密码至少需要 6 位。" });

    const resetRec = await store.get(getResetKey(email), { type: "json" });
    if (!resetRec || Date.now() > resetRec.expiresAt) {
      return jsonResp(400, { ok: false, error: "验证码已过期或不存在，请重新获取。" });
    }
    const candidateHash = sha256(`${resetRec.salt}:${code}`);
    if (candidateHash !== resetRec.codeHash) {
      return jsonResp(400, { ok: false, error: "验证码不正确，请检查后重试。" });
    }

    const userKey = getUserKey(email);
    const user = await store.get(userKey, { type: "json" });
    if (!user) return jsonResp(404, { ok: false, error: "账号不存在。" });

    const newSalt = crypto.randomBytes(16).toString("hex");
    user.salt = newSalt;
    user.hash = hashPassword(newPassword, newSalt);
    await store.setJSON(userKey, user);
    await store.delete(getResetKey(email));

    return jsonResp(200, { ok: true, message: "密码已重置，请使用新密码登录。" });
  }

  // ===== 注册：发送邮箱验证码（防止瞎编邮箱注册） =====
  if (action === "send_register_code") {
    const email = String(body.email || "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) {
      return jsonResp(400, { ok: false, error: "请输入有效的邮箱地址。" });
    }
    const existing = await store.get(getUserKey(email), { type: "json" });
    if (existing) {
      return jsonResp(409, { ok: false, error: "该邮箱已注册，请直接切换到「登录」。" });
    }
    const prevRec = await store.get(getRegCodeKey(email), { type: "json" });
    if (prevRec && prevRec.sentAt && Date.now() - prevRec.sentAt < CODE_COOLDOWN_MS) {
      const waitSec = Math.ceil((CODE_COOLDOWN_MS - (Date.now() - prevRec.sentAt)) / 1000);
      return jsonResp(429, { ok: false, error: `发送太频繁，请在 ${waitSec} 秒后重试。` });
    }
    const qqUser = (process.env.QQ_MAIL_USER || ADMIN_EMAIL).trim();
    const qqPass = (process.env.QQ_MAIL_PASS || "").trim();
    if (!qqPass) {
      return jsonResp(503, {
        ok: false,
        error: "暂未配置 QQ 邮箱授权码（QQ_MAIL_PASS）。请管理员在 Vercel 环境变量中添加后再试。"
      });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(12).toString("hex");
    await store.setJSON(getRegCodeKey(email), {
      salt,
      codeHash: sha256(`${salt}:${code}`),
      sentAt: Date.now(),
      expiresAt: Date.now() + REG_CODE_TTL_MS
    });
    try {
      const transporter = nodemailer.createTransport({
        host: "smtp.qq.com",
        port: 465,
        secure: true,
        auth: { user: qqUser, pass: qqPass }
      });
      await transporter.sendMail({
        from: `"逍遥工具站" <${qqUser}>`,
        to: email,
        subject: "【逍遥工具站】注册邮箱验证码",
        html: `<div style="font-family:sans-serif;line-height:1.7;">
          <p>你好，</p>
          <p>你正在注册「逍遥不是逍遥王4323的工具站」账号，验证码为：</p>
          <p style="font-size:26px;font-weight:700;letter-spacing:4px;color:#38bdf8;">${code}</p>
          <p>验证码 10 分钟内有效。如果不是本人操作，请忽略此邮件。</p>
        </div>`
      });
      return jsonResp(200, { ok: true, message: "验证码已发送到你的邮箱，10 分钟内有效。" });
    } catch (e) {
      return jsonResp(502, { ok: false, error: `QQ 邮箱发送失败：${String((e && e.message) || e).slice(0, 120)}` });
    }
  }

  // ===== 注册 / 登录 =====
  if (action === "register" || action === "login") {
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!EMAIL_RE.test(email)) {
      return jsonResp(400, { ok: false, error: "请输入有效的邮箱地址。" });
    }

    if (action === "register") {
      const code = String(body.code || "").trim();
      if (password.length < 6) return jsonResp(400, { ok: false, error: "密码长度至少需要 6 位。" });
      if (password.length > 128) return jsonResp(400, { ok: false, error: "密码过长。" });
      if (!/^\d{6}$/.test(code)) {
        return jsonResp(400, { ok: false, error: "请先获取并填写 6 位邮箱验证码。" });
      }

      const userKey = getUserKey(email);
      const existing = await store.get(userKey, { type: "json" });
      if (existing) {
        return jsonResp(409, { ok: false, error: "该邮箱已注册，请直接切换到「登录」。" });
      }

      const regRec = await store.get(getRegCodeKey(email), { type: "json" });
      if (!regRec || Date.now() > regRec.expiresAt) {
        return jsonResp(400, { ok: false, error: "邮箱验证码已过期或未发送，请重新获取。" });
      }
      if (sha256(`${regRec.salt}:${code}`) !== regRec.codeHash) {
        return jsonResp(400, { ok: false, error: "邮箱验证码不正确，请检查后重试。" });
      }
      await store.delete(getRegCodeKey(email));

      const salt = crypto.randomBytes(16).toString("hex");
      const hash = hashPassword(password, salt);
      await store.setJSON(userKey, {
        email,
        salt,
        hash,
        role: isAdminEmail(email) ? "admin" : "user",
        banned: false,
        verified: true,
        createdAt: Date.now()
      });

      const index = await getUserIndex(store);
      if (!index.includes(email)) {
        index.push(email);
        await saveUserIndex(store, index);
      }

      const token = crypto.randomBytes(32).toString("hex");
      await store.setJSON(getSessionKey(token), { email, createdAt: Date.now() });

      return jsonResp(201, {
        ok: true,
        email,
        token,
        isAdmin: isAdminEmail(email),
        settings: null,
        announcement: await getAnnouncement(store)
      });
    }

    // login
    if (!password) return jsonResp(400, { ok: false, error: "请输入密码。" });
    const user = await store.get(getUserKey(email), { type: "json" });
    if (!user) {
      return jsonResp(404, { ok: false, error: "该邮箱尚未注册，请先切换到「注册账号」。" });
    }
    if (user.banned && !isAdminEmail(user.email)) {
      return jsonResp(403, { ok: false, error: "该账号已被管理员封禁，请联系管理员。" });
    }
    const valid = verifyPassword(password, user.salt, user.hash);
    if (!valid) {
      return jsonResp(401, { ok: false, error: "密码错误，请重试。" });
    }

    const token = crypto.randomBytes(32).toString("hex");
    await store.setJSON(getSessionKey(token), { email: user.email, createdAt: Date.now() });
    const settings = await store.get(getSettingsKey(user.email), { type: "json" });
    return jsonResp(200, {
      ok: true,
      email: user.email,
      token,
      isAdmin: isAdminEmail(user.email) || user.role === "admin",
      settings: settings || null,
      announcement: await getAnnouncement(store)
    });
  }

  // ===== 以下操作均需登录 =====
  const auth = await requireSession(store, req);
  if (auth.error) return auth.error;

  // --- 云端 API Key 设置 ---
  if (action === "get_settings") {
    const settings = await store.get(getSettingsKey(auth.email), { type: "json" });
    return jsonResp(200, { ok: true, settings: settings || null });
  }
  if (action === "save_settings") {
    const clean = sanitizeSettings(body.settings);
    await store.setJSON(getSettingsKey(auth.email), clean);
    return jsonResp(200, { ok: true, settings: clean });
  }

  // --- 公告栏（所有登录用户可读，仅管理员可改） ---
  if (action === "get_announcement") {
    return jsonResp(200, { ok: true, announcement: await getAnnouncement(store) });
  }
  if (action === "set_announcement") {
    if (!auth.isAdmin) return jsonResp(403, { ok: false, error: "仅管理员可以修改公告。" });
    const title = String(body.title || "").trim().slice(0, 120) || "每日更新通知";
    const content = String(body.content || "").trim().slice(0, 2000);
    if (!content) return jsonResp(400, { ok: false, error: "公告内容不能为空。" });
    const announcement = { title, content, updatedAt: Date.now(), updatedBy: auth.email };
    await store.setJSON("site/announcement", announcement);
    return jsonResp(200, { ok: true, announcement });
  }

  // --- 留言板（所有登录用户可提交，仅管理员可查看与删除） ---
  if (action === "submit_message") {
    const content = String(body.content || "").trim().slice(0, 1000);
    if (!content) return jsonResp(400, { ok: false, error: "请输入留言内容。" });
    const list = await getMessages(store);
    list.unshift({
      id: crypto.randomBytes(8).toString("hex"),
      email: auth.email,
      content,
      createdAt: Date.now()
    });
    if (list.length > 200) list.length = 200;
    await store.setJSON("messages/index", list);
    return jsonResp(201, { ok: true, message: "留言已提交，仅管理员可见。" });
  }
  if (action === "admin_list_messages") {
    if (!auth.isAdmin) return jsonResp(403, { ok: false, error: "仅管理员可查看留言板。" });
    return jsonResp(200, { ok: true, messages: await getMessages(store) });
  }
  if (action === "admin_delete_message") {
    if (!auth.isAdmin) return jsonResp(403, { ok: false, error: "仅管理员可删除留言。" });
    const id = String(body.id || "").trim();
    const list = (await getMessages(store)).filter((m) => m.id !== id);
    await store.setJSON("messages/index", list);
    return jsonResp(200, { ok: true, messages: list });
  }

  // --- 管理员用户管理 ---
  if (action === "admin_list_users") {
    if (!auth.isAdmin) return jsonResp(403, { ok: false, error: "仅管理员可访问。" });
    const index = await getUserIndex(store);
    const users = [];
    for (const email of index) {
      const u = await store.get(getUserKey(email), { type: "json" });
      if (u) {
        users.push({
          email: u.email,
          role: isAdminEmail(u.email) ? "admin" : (u.role || "user"),
          banned: !!u.banned,
          createdAt: u.createdAt || 0
        });
      }
    }
    const msgList = await getMessages(store);
    const driveList = await getDriveIndex(store);
    const bannedCount = users.filter((u) => u.banned).length;
    return jsonResp(200, {
      ok: true,
      users,
      stats: {
        totalUsers: users.length,
        bannedUsers: bannedCount,
        totalMessages: msgList.length,
        totalFiles: driveList.length
      }
    });
  }
  if (action === "admin_set_ban") {
    if (!auth.isAdmin) return jsonResp(403, { ok: false, error: "仅管理员可操作。" });
    const target = String(body.email || "").trim().toLowerCase();
    const banned = !!body.banned;
    if (isAdminEmail(target)) return jsonResp(400, { ok: false, error: "不能封禁管理员账号。" });
    const key = getUserKey(target);
    const user = await store.get(key, { type: "json" });
    if (!user) return jsonResp(404, { ok: false, error: "未找到该用户。" });
    user.banned = banned;
    await store.setJSON(key, user);
    return jsonResp(200, { ok: true, email: target, banned });
  }
  if (action === "admin_delete_user") {
    if (!auth.isAdmin) return jsonResp(403, { ok: false, error: "仅管理员可操作。" });
    const target = String(body.email || "").trim().toLowerCase();
    if (isAdminEmail(target)) return jsonResp(400, { ok: false, error: "不能删除管理员账号。" });
    await store.delete(getUserKey(target));
    await store.delete(getSettingsKey(target));
    const index = (await getUserIndex(store)).filter((e) => e !== target);
    await saveUserIndex(store, index);
    return jsonResp(200, { ok: true });
  }

  // --- 临时网盘（私人/公开严格分类 + 外链下载 + 单文件上限 2.5 MB） ---
  const buildDrivePayload = (list, email, isAdmin) => {
    const normalizeVis = (f) => (f.visibility === "public" ? "public" : "private");
    const privateFiles = list
      .filter((f) => normalizeVis(f) === "private" && f.uploadedBy === email)
      .map((f) => ({ ...f, visibility: "private" }));
    const publicFiles = list
      .filter((f) => normalizeVis(f) === "public")
      .map((f) => ({ ...f, visibility: "public" }));
    const resp = {
      ok: true,
      privateFiles,
      publicFiles,
      files: publicFiles
    };
    if (isAdmin) {
      resp.adminPublicFiles = publicFiles;
    }
    return resp;
  };

  if (action === "drive_list") {
    const list = await getDriveIndex(store);
    return jsonResp(200, buildDrivePayload(list, auth.email, auth.isAdmin));
  }

  if (action === "drive_upload") {
    const name = String(body.name || "").trim().slice(0, 120);
    const mime = String(body.mime || "application/octet-stream").trim().slice(0, 120);
    const dataBase64 = String(body.dataBase64 || "");
    const visibility = body.visibility === "public" ? "public" : "private";
    if (!name || !dataBase64) {
      return jsonResp(400, { ok: false, error: "请选择有效文件。" });
    }
    const approxBytes = Math.floor((dataBase64.length * 3) / 4);
    if (approxBytes > MAX_DRIVE_FILE_BYTES) {
      return jsonResp(413, { ok: false, error: "文件超过 2.5 MB 上限，请选择更小的文件。" });
    }
    const list = await getDriveIndex(store);
    if (list.length >= MAX_DRIVE_FILES) {
      return jsonResp(400, { ok: false, error: `临时网盘最多存放 ${MAX_DRIVE_FILES} 个文件，请先清理旧文件。` });
    }
    const id = crypto.randomBytes(10).toString("hex");
    const shareToken = crypto.randomBytes(16).toString("hex");
    await store.setJSON(`drive/file/${id}`, { name, mime, dataBase64 });
    const meta = {
      id,
      name,
      size: Number(body.size) || approxBytes,
      mime,
      visibility,
      shareToken,
      uploadedBy: auth.email,
      uploadedAt: Date.now()
    };
    list.unshift(meta);
    await store.setJSON("drive/index", list);
    return jsonResp(201, { file: meta, ...buildDrivePayload(list, auth.email, auth.isAdmin) });
  }

  if (action === "drive_get_share_link") {
    const id = String(body.id || "").trim();
    if (!id) return jsonResp(400, { ok: false, error: "缺少文件 ID。" });
    const list = await getDriveIndex(store);
    const target = list.find((f) => f.id === id);
    if (!target) return jsonResp(404, { ok: false, error: "文件不存在。" });
    const vis = target.visibility === "public" ? "public" : "private";
    if (vis === "private" && target.uploadedBy !== auth.email) {
      return jsonResp(403, { ok: false, error: "无权获取他人的私人文件外链。" });
    }
    if (!target.shareToken) {
      target.shareToken = crypto.randomBytes(16).toString("hex");
      await store.setJSON("drive/index", list);
    }
    return jsonResp(200, {
      ok: true,
      id: target.id,
      shareToken: target.shareToken,
      visibility: vis,
      name: target.name
    });
  }

  if (action === "drive_download") {
    const id = String(body.id || "").trim();
    if (!id) return jsonResp(400, { ok: false, error: "缺少文件 ID。" });
    const list = await getDriveIndex(store);
    const meta = list.find((f) => f.id === id);
    if (!meta) return jsonResp(404, { ok: false, error: "文件不存在或已被删除。" });
    const vis = meta.visibility === "public" ? "public" : "private";
    if (vis === "private" && meta.uploadedBy !== auth.email) {
      return jsonResp(403, { ok: false, error: "无权访问他人的私人文件。" });
    }
    const rec = await store.get(`drive/file/${id}`, { type: "json" });
    if (!rec) return jsonResp(404, { ok: false, error: "文件不存在或已被删除。" });
    if (!meta.shareToken) {
      meta.shareToken = crypto.randomBytes(16).toString("hex");
      await store.setJSON("drive/index", list);
    }
    return jsonResp(200, {
      ok: true,
      file: {
        ...rec,
        id: meta.id,
        visibility: vis,
        shareToken: meta.shareToken,
        uploadedBy: meta.uploadedBy
      }
    });
  }

  if (action === "drive_delete") {
    const id = String(body.id || "").trim();
    const list = await getDriveIndex(store);
    const target = list.find((f) => f.id === id);
    if (!target) return jsonResp(404, { ok: false, error: "文件不存在。" });
    const vis = target.visibility === "public" ? "public" : "private";
    if (vis === "private") {
      if (target.uploadedBy !== auth.email) {
        return jsonResp(403, { ok: false, error: "私人文件仅上传者本人可以删除。" });
      }
    } else if (!auth.isAdmin && target.uploadedBy !== auth.email) {
      return jsonResp(403, { ok: false, error: "仅上传者或管理员可以删除该公开文件。" });
    }
    await store.delete(`drive/file/${id}`);
    const next = list.filter((f) => f.id !== id);
    await store.setJSON("drive/index", next);
    return jsonResp(200, buildDrivePayload(next, auth.email, auth.isAdmin));
  }

  // --- 自定义外链（管理员添加所有人可见，普通用户添加仅自己可见） ---
  const isSafeExternalUrl = (raw) => {
    try {
      const u = new URL(String(raw || "").trim());
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return u.toString();
    } catch {
      return null;
    }
  };
  const getUserLinksKey = (email) => `links/user/${sha256(email)}`;
  const readPublicLinks = async () => {
    const arr = await store.get("links/public", { type: "json" });
    return Array.isArray(arr) ? arr : [];
  };
  const readPrivateLinks = async (email) => {
    const arr = await store.get(getUserLinksKey(email), { type: "json" });
    return Array.isArray(arr) ? arr : [];
  };

  if (action === "links_list") {
    const [publicLinks, privateLinks] = await Promise.all([
      readPublicLinks(),
      readPrivateLinks(auth.email)
    ]);
    return jsonResp(200, { ok: true, publicLinks, privateLinks });
  }

  if (action === "links_add") {
    const title = String(body.title || "").trim().slice(0, 60);
    const desc = String(body.desc || "").trim().slice(0, 120);
    const safeUrl = isSafeExternalUrl(body.url);
    if (!title) return jsonResp(400, { ok: false, error: "请填写外链名称。" });
    if (!safeUrl) return jsonResp(400, { ok: false, error: "请输入有效的 http:// 或 https:// 网址。" });

    const item = {
      id: crypto.randomBytes(8).toString("hex"),
      title,
      url: safeUrl,
      desc,
      scope: auth.isAdmin ? "public" : "private",
      createdBy: auth.email,
      createdAt: Date.now()
    };

    if (auth.isAdmin) {
      const pub = await readPublicLinks();
      if (pub.length >= 100) return jsonResp(400, { ok: false, error: "公开外链最多 100 条。" });
      pub.unshift(item);
      await store.setJSON("links/public", pub);
      const priv = await readPrivateLinks(auth.email);
      return jsonResp(201, { ok: true, item, publicLinks: pub, privateLinks: priv });
    } else {
      const priv = await readPrivateLinks(auth.email);
      if (priv.length >= 100) return jsonResp(400, { ok: false, error: "私人外链最多 100 条。" });
      priv.unshift(item);
      await store.setJSON(getUserLinksKey(auth.email), priv);
      const pub = await readPublicLinks();
      return jsonResp(201, { ok: true, item, publicLinks: pub, privateLinks: priv });
    }
  }

  if (action === "links_delete") {
    const id = String(body.id || "").trim();
    const scope = body.scope === "public" ? "public" : "private";
    if (!id) return jsonResp(400, { ok: false, error: "缺少外链 ID。" });

    if (scope === "public") {
      if (!auth.isAdmin) return jsonResp(403, { ok: false, error: "仅管理员可以删除公开外链。" });
      const pub = (await readPublicLinks()).filter((x) => x.id !== id);
      await store.setJSON("links/public", pub);
      const priv = await readPrivateLinks(auth.email);
      return jsonResp(200, { ok: true, publicLinks: pub, privateLinks: priv });
    } else {
      const priv = (await readPrivateLinks(auth.email)).filter((x) => x.id !== id);
      await store.setJSON(getUserLinksKey(auth.email), priv);
      const pub = await readPublicLinks();
      return jsonResp(200, { ok: true, publicLinks: pub, privateLinks: priv });
    }
  }

  return jsonResp(400, { ok: false, error: "未知操作" });
};
