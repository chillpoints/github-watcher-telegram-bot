const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const axios = require('axios');
const TelegramBot = require('node-telegram-bot-api');

// 日志助手
function log(level, message, error = null) {
  const timestamp = new Date().toISOString();
  if (error) {
    console.error(`[${timestamp}] [${level}] ${message}`, error);
  } else {
    console.log(`[${timestamp}] [${level}] ${message}`);
  }
}

// 数据库路径配置
const DB_PATH = path.resolve(__dirname, '..', 'data.db');

// 初始化 SQLite 数据库
let db;

function initDb() {
  db = new sqlite3.Database(DB_PATH, (err) => {
    if (err) {
      log('ERROR', 'Could not connect to database', err);
      process.exit(1);
    }
    // 配置繁忙等待超时为 30 秒，并启用 WAL 模式以处理并发读写
    db.configure("busyTimeout", 30000);
    db.run("PRAGMA journal_mode=WAL;", (pragmaErr) => {
      if (pragmaErr) log('ERROR', 'Failed to set WAL mode', pragmaErr);
    });
  });

  db.serialize(() => {
    db.run(`
      CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT
      )
    `);
    db.run(`
      CREATE TABLE IF NOT EXISTS push_targets (
        chat_id TEXT PRIMARY KEY,
        added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    db.run(`
      CREATE TABLE IF NOT EXISTS targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT,
        identifier TEXT UNIQUE,
        last_status TEXT,
        added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 默认配置
    db.run("INSERT OR IGNORE INTO config (key, value) VALUES ('interval', '30')");
    db.run("INSERT OR IGNORE INTO config (key, value) VALUES ('lang', 'zh')");
    db.run("INSERT OR IGNORE INTO config (key, value) VALUES ('github_token', '')");
    db.run("INSERT OR IGNORE INTO config (key, value) VALUES ('admin_id', '')");
    
    log('INFO', 'Database initialized successfully.');
    startBot();
  });
}

// 配置数据库 Helper 包装为 Promise
function getDbAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

function getDbGet(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function runDb(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve(this);
    });
  });
}

async function getConfig(key, defaultValue = '') {
  try {
    const row = await getDbGet("SELECT value FROM config WHERE key = ?", [key]);
    return row ? row.value : defaultValue;
  } catch (err) {
    log('ERROR', `Error getting config for ${key}`, err);
    return defaultValue;
  }
}

async function setConfig(key, value) {
  try {
    await runDb("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)", [key, String(value)]);
  } catch (err) {
    log('ERROR', `Error setting config ${key}`, err);
  }
}

async function getPushTargets() {
  try {
    const rows = await getDbAll("SELECT chat_id FROM push_targets");
    return rows.map(r => r.chat_id);
  } catch (err) {
    log('ERROR', 'Error getting push targets', err);
    return [];
  }
}

async function addPushTarget(chatId) {
  try {
    await runDb("INSERT OR IGNORE INTO push_targets (chat_id) VALUES (?)", [String(chatId)]);
    return true;
  } catch (err) {
    log('ERROR', `Error adding push target ${chatId}`, err);
    return false;
  }
}

async function removePushTarget(chatId) {
  try {
    await runDb("DELETE FROM push_targets WHERE chat_id = ?", [String(chatId)]);
    return true;
  } catch (err) {
    log('ERROR', `Error removing push target ${chatId}`, err);
    return false;
  }
}

// 翻译包
const LANG_MESSAGES = {
  zh: {
    unauthorized: "⚠️ 未授权的会话。请在部署脚本中添加此 Chat ID 以启用监控推送：`{}`",
    add_usage: "💡 使用方法: `/add GitHub链接`\n例如:\n`/add https://github.com/owner/repo` (监控项目)\n`/add https://github.com/username` (监控用户)",
    invalid_url: "❌ 无效的 GitHub 链接。请输入项目链接或用户主页链接。",
    checking: "🔍 正在向 GitHub 验证该目标，请稍候...",
    verify_failed: "❌ 验证失败。目标不存在，或者 GitHub API 速率受到限制。",
    already_exists: "ℹ️ 该目标已在监控列表中。",
    add_success: "✅ 成功添加监控！\n类型: {}\n目标: {}",
    config_title: "⚙️ *Bot 当前配置*：\n\n- 轮询间隔: `{}分钟`\n- 推送语言: `{}`\n- GitHub Token: `{}`\n- 已授权 Chat ID 列表:\n{}",
    config_usage: "💡 *配置修改说明*:\n使用 `/config <键> <值>` 修改配置:\n- `/config interval <分钟数>` (设置轮询间隔，最小 1 分钟)\n- `/config lang <zh/en>` (设置推送语言)\n- `/config github_token <your_token>` (设置 GitHub Token，输入 `clear` 清除)\n- `/config add_chat <id>` (添加推送 ID)\n- `/config del_chat <id>` (删除推送 ID)",
    config_success: "✅ 配置 `{}` 已更新为 `{}`",
    config_invalid: "❌ 无效的配置项或配置值。",
    chat_added: "✅ 推送 ID `{}` 已成功添加。",
    chat_deleted: "✅ 推送 ID `{}` 已成功删除。",
    no_users: "ℹ️ 当前未监控任何 GitHub 用户。使用 `/add` 来监控用户。",
    no_projects: "ℹ️ 当前未监控任何 GitHub 项目。使用 `/add` 来监控项目。",
    user_list: "👤 *当前监控的 GitHub 用户列表*:\n\n{}\n\n💡 提示: 发送 `/user delete <用户名>` 可以取消监控该用户。",
    project_list: "📦 *当前监控的 GitHub 项目列表*:\n\n{}\n\n💡 提示: 发送 `/project delete <所有者/仓库>` 可以取消监控该项目。",
    delete_success: "🗑️ 已成功取消对 {} `{}` 的监控。",
    delete_not_found: "❌ 未在监控列表中找到该目标。",
    update_project_notify: "📢 *GitHub 项目更新*:\n用户 `{}` 提交了项目 `{}` 的新更新。",
    update_user_notify: "📢 *GitHub 用户活动*:\n用户 `{}` 提交了项目 `{}` 的新更新。",
    only_admin: "⚠️ 权限不足。只有管理员 (Admin ID: `{}`) 有权执行此配置指令。"
  },
  en: {
    unauthorized: "⚠️ Unauthorized session. Please add this Chat ID in the deployment script to enable push notifications: `{}`",
    add_usage: "💡 Usage: `/add <GitHub_URL>`\nExample:\n`/add https://github.com/owner/repo` (Monitor Project)\n`/add https://github.com/username` (Monitor User)",
    invalid_url: "❌ Invalid GitHub link. Please enter a valid repository or user profile URL.",
    checking: "🔍 Verifying target with GitHub, please wait...",
    verify_failed: "❌ Verification failed. Target does not exist, or GitHub API rate limit exceeded.",
    already_exists: "ℹ️ This target is already being monitored.",
    add_success: "✅ Successfully added target!\nType: {}\nTarget: {}",
    config_title: "⚙️ *Bot Current Configuration*:\n\n- Interval: `{} minutes`\n- Push Language: `{}`\n- GitHub Token: `{}`\n- Authorized Chat IDs:\n{}",
    config_usage: "💡 *Configuration Help*:\nUse `/config <key> <value>` to update:\n- `/config interval <minutes>` (Set check interval, min 1)\n- `/config lang <zh/en>` (Set push language)\n- `/config github_token <your_token>` (Set GitHub Token, use `clear` to remove)\n- `/config add_chat <id>` (Add push chat ID)\n- `/config del_chat <id>` (Remove push chat ID)",
    config_success: "✅ Configuration `{}` updated to `{}`",
    config_invalid: "❌ Invalid configuration key or value.",
    chat_added: "✅ Push Chat ID `{}` added successfully.",
    chat_deleted: "✅ Push Chat ID `{}` removed successfully.",
    no_users: "ℹ️ No GitHub users currently monitored. Use `/add` to monitor a user.",
    no_projects: "ℹ️ No GitHub projects currently monitored. Use `/add` to monitor a project.",
    user_list: "👤 *Monitored GitHub Users*:\n\n{}\n\n💡 Tip: Send `/user delete <username>` to stop monitoring.",
    project_list: "📦 *Monitored GitHub Projects*:\n\n{}\n\n💡 Tip: Send `/project delete <owner/repo>` to stop monitoring.",
    delete_success: "🗑️ Successfully stopped monitoring {} `{}`.",
    delete_not_found: "❌ Target not found in the monitored list.",
    update_project_notify: "📢 *GitHub Project Update*:\nUser `{}` pushed new updates to `{}`.",
    update_user_notify: "📢 *GitHub User Activity*:\nUser `{}` pushed new updates to `{}`.",
    only_admin: "⚠️ Permission denied. Only the administrator (Admin ID: `{}`) is authorized to execute this command."
  }
};

async function getMsg(key) {
  let lang = await getConfig('lang', 'zh');
  if (!LANG_MESSAGES[lang]) lang = 'zh';
  return LANG_MESSAGES[lang][key] || '';
}

// 权限校验助手
async function checkAuth(bot, msg) {
  const chatId = String(msg.chat.id);
  let authorizedIds = await getPushTargets();
  
  if (authorizedIds.length === 0) {
    await addPushTarget(chatId);
    authorizedIds = [chatId];
    log('INFO', `Automatically added first chat_id ${chatId} as authorized target.`);
  }

  if (!authorizedIds.includes(chatId)) {
    const unauthMsg = await getMsg('unauthorized');
    try {
      await bot.sendMessage(chatId, unauthMsg.replace('{}', chatId), { parse_mode: 'Markdown' });
    } catch (err) {
      log('ERROR', `Failed to send unauthorized notification to ${chatId}`, err);
    }
    return false;
  }
  return true;
}

// 管理员鉴权助手
async function checkAdmin(bot, msg) {
  const chatId = String(msg.chat.id);
  let adminId = await getConfig('admin_id');
  if (!adminId) {
    await setConfig('admin_id', chatId);
    adminId = chatId;
    log('INFO', `Automatically configured admin_id as ${chatId}`);
  }

  if (chatId !== adminId) {
    const onlyAdminMsg = await getMsg('only_admin');
    try {
      await bot.sendMessage(chatId, onlyAdminMsg.replace('{}', adminId), { parse_mode: 'Markdown' });
    } catch (err) {
      log('ERROR', `Failed to send only_admin notification to ${chatId}`, err);
    }
    return false;
  }
  return true;
}

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// 差异化延迟消息推送，防止触发 Telegram API 速率限制
async function sendMessageRateLimited(bot, chatId, msg) {
  try {
    await bot.sendMessage(chatId, msg, { parse_mode: 'Markdown' });
    if (String(chatId).startsWith('-')) {
      await delay(1500); // 群组推送间隔 1.5 秒
    } else {
      await delay(200);  // 私聊推送间隔 0.2 秒
    }
  } catch (err) {
    log('ERROR', `Failed to send message to ${chatId}`, err.message);
  }
}

// 解析 URL
function parseGithubUrl(url) {
  url = url.trim().replace(/\/+$/, '');
  const prefixes = ['https://github.com/', 'http://github.com/', 'github.com/'];
  for (const prefix of prefixes) {
    if (url.toLowerCase().startsWith(prefix)) {
      url = url.substring(prefix.length);
      break;
    }
  }

  const parts = url.split('/').filter(p => p);
  if (parts.length >= 2) {
    return { type: 'project', identifier: `${parts[0]}/${parts[1]}` };
  } else if (parts.length === 1) {
    return { type: 'user', identifier: parts[0] };
  }
  return { type: null, identifier: null };
}

// 获取 GitHub API Headers
async function getGithubHeaders() {
  const token = await getConfig('github_token');
  const headers = {
    'Accept': 'application/vnd.github.v3+json',
    'User-Agent': 'GitHub-Watcher-Telegram-Bot'
  };
  if (token && token.trim() && token.toLowerCase() !== 'clear') {
    headers['Authorization'] = `token ${token.trim()}`;
  }
  return headers;
}

// 验证目标并获取初始状态
async function verifyAndGetStatus(type, identifier) {
  const headers = await getGithubHeaders();
  const options = { headers, timeout: 10000 };

  if (type === 'project') {
    const repoUrl = `https://api.github.com/repos/${identifier}`;
    const commitsUrl = `https://api.github.com/repos/${identifier}/commits?per_page=1`;
    try {
      const repoRes = await axios.get(repoUrl, options);
      if (repoRes.status !== 200) return null;

      try {
        const commitRes = await axios.get(commitsUrl, options);
        if (commitRes.status === 200 && commitRes.data.length > 0) {
          const latestCommit = commitRes.data[0];
          let author = 'Unknown';
          if (latestCommit.commit && latestCommit.commit.author) {
            author = latestCommit.commit.author.name || 'Unknown';
          } else if (latestCommit.author) {
            author = latestCommit.author.login || 'Unknown';
          }
          return JSON.stringify({ sha: latestCommit.sha, author });
        }
      } catch (e) {
        log('WARN', `Could not get commits for ${identifier}, registering empty`, e);
      }
      return JSON.stringify({ sha: '', author: 'None' });
    } catch (err) {
      log('ERROR', `Error verifying repository ${identifier}`, err.message);
      return null;
    }
  } else {
    const userUrl = `https://api.github.com/users/${identifier}`;
    const reposUrl = `https://api.github.com/users/${identifier}/repos?sort=pushed&per_page=100`;
    try {
      const userRes = await axios.get(userUrl, options);
      if (userRes.status !== 200) return null;

      try {
        const reposRes = await axios.get(reposUrl, options);
        if (reposRes.status === 200) {
          const repoStatus = {};
          reposRes.data.forEach(repo => {
            repoStatus[String(repo.id)] = repo.pushed_at || '';
          });
          return JSON.stringify({ repos: repoStatus });
        }
      } catch (e) {
        log('WARN', `Could not get repos for user ${identifier}`, e);
      }
      return JSON.stringify({ repos: {} });
    } catch (err) {
      log('ERROR', `Error verifying user ${identifier}`, err.message);
      return null;
    }
  }
}

// 核心 Bot 启动与命令处理器
async function startBot() {
  const telegramToken = await getConfig('telegram_token');
  if (!telegramToken) {
    log('ERROR', 'telegram_token is empty in database. Exiting.');
    process.exit(1);
  }

  const bot = new TelegramBot(telegramToken, { polling: true });
  log('INFO', 'Telegram Bot polling started.');

  // /start 或 /help
  bot.onText(/^\/(start|help)/, async (msg) => {
    if (!(await checkAuth(bot, msg))) return;
    const lang = await getConfig('lang', 'zh');
    let welcome = '';
    if (lang === 'zh') {
      welcome = "👋 欢迎使用 GitHub 监控机器人！\n\n" +
                "本机器人可以帮您实时监控 GitHub 项目和用户动态。\n\n" +
                "📋 *主要命令*:\n" +
                "🔹 `/add <链接>` - 添加监控（支持项目或用户链接）\n" +
                "🔹 `/user` - 查看并管理监控的用户列表\n" +
                "🔹 `/project` - 查看并管理监控的项目列表\n" +
                "🔹 `/config` - 查看并修改 Bot 设置";
    } else {
      welcome = "👋 Welcome to GitHub Watcher Bot!\n\n" +
                "I can help you monitor GitHub repositories and user updates in real-time.\n\n" +
                "📋 *Core Commands*:\n" +
                "🔹 `/add <URL>` - Add a target to monitor (project or user URL)\n" +
                "🔹 `/user` - View and manage monitored users\n" +
                "🔹 `/project` - View and manage monitored projects\n" +
                "🔹 `/config` - View and update Bot configurations";
    }
    bot.sendMessage(msg.chat.id, welcome, { parse_mode: 'Markdown' });
  });

  // /add
  bot.onText(/^\/add(?: (.+))?/, async (msg, match) => {
    if (!(await checkAuth(bot, msg))) return;
    if (!(await checkAdmin(bot, msg))) return;
    const args = match[1];
    if (!args) {
      bot.sendMessage(msg.chat.id, await getMsg('add_usage'), { parse_mode: 'Markdown' });
      return;
    }

    const { type, identifier } = parseGithubUrl(args);
    if (!type || !identifier) {
      bot.sendMessage(msg.chat.id, await getMsg('invalid_url'));
      return;
    }

    // 检查是否已存在
    try {
      const exists = await getDbGet("SELECT id FROM targets WHERE type = ? AND identifier = ?", [type, identifier]);
      if (exists) {
        bot.sendMessage(msg.chat.id, await getMsg('already_exists'));
        return;
      }
    } catch (err) {
      log('ERROR', 'DB Query error', err);
    }

    const checkingMsg = await bot.sendMessage(msg.chat.id, await getMsg('checking'));

    // 验证并写入
    const initialStatus = await verifyAndGetStatus(type, identifier);
    if (initialStatus === null) {
      bot.editMessageText(await getMsg('verify_failed'), { chat_id: msg.chat.id, message_id: checkingMsg.message_id });
      return;
    }

    try {
      await runDb("INSERT INTO targets (type, identifier, last_status) VALUES (?, ?, ?)", [type, identifier, initialStatus]);
      const typeStr = type === 'project' ? "项目 (Project)" : "用户 (User)";
      const successMsg = (await getMsg('add_success')).replace('{}', typeStr).replace('{}', identifier);
      bot.editMessageText(successMsg, { chat_id: msg.chat.id, message_id: checkingMsg.message_id });
    } catch (err) {
      log('ERROR', 'DB insert error', err);
      bot.editMessageText("❌ 数据库写入失败。", { chat_id: msg.chat.id, message_id: checkingMsg.message_id });
    }
  });

  // /config
  bot.onText(/^\/config(?: (.+))?/, async (msg, match) => {
    if (!(await checkAuth(bot, msg))) return;
    if (!(await checkAdmin(bot, msg))) return;
    const args = match[1];

    if (!args) {
      // 展示当前配置
      const interval = await getConfig('interval', '30');
      const lang = await getConfig('lang', 'zh');
      const token = await getConfig('github_token', '');
      const tokenStatus = (token && token.toLowerCase() !== 'clear') ? "已配置 (Configured)" : "未配置 (Not Configured)";
      
      const chatList = await getPushTargets();
      const chatsStr = chatList.map(c => `- \`${c}\``).join('\n');

      const configTitle = (await getMsg('config_title'))
        .replace('{}', interval)
        .replace('{}', lang)
        .replace('{}', tokenStatus)
        .replace('{}', chatsStr);
      
      const configUsage = await getMsg('config_usage');
      
      bot.sendMessage(msg.chat.id, `${configTitle}\n\n${configUsage}`, { parse_mode: 'Markdown' });
      return;
    }

    // 参数修改逻辑
    const parts = args.trim().split(/\s+/);
    if (parts.length < 2) {
      bot.sendMessage(msg.chat.id, await getMsg('config_invalid'));
      return;
    }

    const key = parts[0].toLowerCase();
    const val = parts.slice(1).join(' ').trim();

    if (key === 'interval') {
      const intervalInt = parseInt(val, 10);
      if (isNaN(intervalInt) || intervalInt < 1) {
        bot.sendMessage(msg.chat.id, "❌ 间隔时间必须是大于等于 1 的整数 (分钟)。");
      } else {
        await setConfig('interval', String(intervalInt));
        bot.sendMessage(msg.chat.id, (await getMsg('config_success')).replace('{}', 'interval').replace('{}', val));
      }
    } else if (key === 'lang') {
      if (['zh', 'en'].includes(val)) {
        await setConfig('lang', val);
        bot.sendMessage(msg.chat.id, (await getMsg('config_success')).replace('{}', 'lang').replace('{}', val));
      } else {
        bot.sendMessage(msg.chat.id, "❌ 语言仅支持 `zh` (中文) 或 `en` (English)。");
      }
    } else if (key === 'github_token') {
      await setConfig('github_token', val);
      const mask = val === 'clear' ? "Cleared" : (val.length > 6 ? val.substring(0, 6) + "..." : "***");
      bot.sendMessage(msg.chat.id, (await getMsg('config_success')).replace('{}', 'github_token').replace('{}', mask));
    } else if (key === 'add_chat') {
      if (await addPushTarget(val)) {
        bot.sendMessage(msg.chat.id, (await getMsg('chat_added')).replace('{}', val));
      } else {
        bot.sendMessage(msg.chat.id, "❌ 添加推送 ID 失败。");
      }
    } else if (key === 'del_chat') {
      if (await removePushTarget(val)) {
        bot.sendMessage(msg.chat.id, (await getMsg('chat_deleted')).replace('{}', val));
      } else {
        bot.sendMessage(msg.chat.id, "❌ 删除推送 ID 失败。");
      }
    } else {
      bot.sendMessage(msg.chat.id, await getMsg('config_invalid'));
    }
  });

  // /user
  bot.onText(/^\/user(?: (.+))?/, async (msg, match) => {
    if (!(await checkAuth(bot, msg))) return;
    if (!(await checkAdmin(bot, msg))) return;
    const args = match[1];

    if (args) {
      const parts = args.trim().split(/\s+/);
      if (parts.length >= 2 && ['del', 'delete'].includes(parts[0].toLowerCase())) {
        const targetUser = parts[1].trim();
        try {
          await runDb("DELETE FROM targets WHERE type = 'user' AND identifier = ?", [targetUser]);
          bot.sendMessage(msg.chat.id, (await getMsg('delete_success')).replace('{}', '用户').replace('{}', targetUser));
        } catch (err) {
          bot.sendMessage(msg.chat.id, await getMsg('delete_not_found'));
        }
        return;
      }
    }

    try {
      const rows = await getDbAll("SELECT identifier, added_at FROM targets WHERE type = 'user' ORDER BY added_at DESC");
      if (rows.length === 0) {
        bot.sendMessage(msg.chat.id, await getMsg('no_users'));
        return;
      }

      const userLines = rows.map((r, i) => `${i + 1}. [${r.identifier}](https://github.com/${r.identifier}) (添加于: ${r.added_at.substring(0, 16)})`).join('\n');
      const userListMsg = await getMsg('user_list');
      bot.sendMessage(msg.chat.id, userListMsg.replace('{}', userLines), { parse_mode: 'Markdown', disable_web_page_preview: true });
    } catch (err) {
      log('ERROR', 'DB Error querying users', err);
    }
  });

  // /project
  bot.onText(/^\/project(?: (.+))?/, async (msg, match) => {
    if (!(await checkAuth(bot, msg))) return;
    if (!(await checkAdmin(bot, msg))) return;
    const args = match[1];

    if (args) {
      const parts = args.trim().split(/\s+/);
      if (parts.length >= 2 && ['del', 'delete'].includes(parts[0].toLowerCase())) {
        const targetProj = parts[1].trim();
        try {
          await runDb("DELETE FROM targets WHERE type = 'project' AND identifier = ?", [targetProj]);
          bot.sendMessage(msg.chat.id, (await getMsg('delete_success')).replace('{}', '项目').replace('{}', targetProj));
        } catch (err) {
          bot.sendMessage(msg.chat.id, await getMsg('delete_not_found'));
        }
        return;
      }
    }

    try {
      const rows = await getDbAll("SELECT identifier, added_at FROM targets WHERE type = 'project' ORDER BY added_at DESC");
      if (rows.length === 0) {
        bot.sendMessage(msg.chat.id, await getMsg('no_projects'));
        return;
      }

      const projLines = rows.map((r, i) => `${i + 1}. [${r.identifier}](https://github.com/${r.identifier}) (添加于: ${r.added_at.substring(0, 16)})`).join('\n');
      const projectListMsg = await getMsg('project_list');
      bot.sendMessage(msg.chat.id, projectListMsg.replace('{}', projLines), { parse_mode: 'Markdown', disable_web_page_preview: true });
    } catch (err) {
      log('ERROR', 'DB Error querying projects', err);
    }
  });

  // 异常崩溃自动重启轮询
  bot.on('polling_error', (error) => {
    log('ERROR', 'Telegram polling error', error.message);
  });

  // 启动后台轮询线程（用异步定时循环模拟）
  githubPollingLoop(bot);
}

// 模拟 Python 后台线程的定时轮询循环
async function githubPollingLoop(bot) {
  log('INFO', 'GitHub polling loop started.');

  while (true) {
    try {
      const interval = parseInt(await getConfig('interval', '30'), 10);
      const lang = await getConfig('lang', 'zh');
      const pushIds = await getPushTargets();

      if (pushIds.length === 0) {
        log('INFO', 'No authorized chat IDs. Skipping check cycle.');
      } else {
        const targets = await getDbAll("SELECT id, type, identifier, last_status FROM targets");
        const headers = await getGithubHeaders();
        const options = { headers, timeout: 10000 };

        for (const target of targets) {
          const targetId = target.id;
          const targetType = target.type;
          const identifier = target.identifier;
          const lastStatusRaw = target.last_status;

          let lastStatus = {};
          try {
            lastStatus = lastStatusRaw ? JSON.parse(lastStatusRaw) : {};
          } catch (e) {
            lastStatus = {};
          }

          if (targetType === 'project') {
            const commitsUrl = `https://api.github.com/repos/${identifier}/commits?per_page=1`;
            try {
              const res = await axios.get(commitsUrl, options);
              if (res.status === 200 && res.data.length > 0) {
                const latestCommit = res.data[0];
                const latestSha = latestCommit.sha;

                if (lastStatus.sha && latestSha !== lastStatus.sha) {
                  let author = 'Unknown';
                  if (latestCommit.commit && latestCommit.commit.author) {
                    author = latestCommit.commit.author.name || 'Unknown';
                  } else if (latestCommit.author) {
                    author = latestCommit.author.login || 'Unknown';
                  }

                  // 触发推送
                  const msg = LANG_MESSAGES[lang]['update_project_notify']
                    .replace('{}', author)
                    .replace('{}', identifier);
                  
                  for (const cid of pushIds) {
                    await sendMessageRateLimited(bot, cid, msg);
                  }

                  // 更新状态
                  const newStatus = JSON.stringify({ sha: latestSha, author });
                  await runDb("UPDATE targets SET last_status = ? WHERE id = ?", [newStatus, targetId]);
                  log('INFO', `Project ${identifier} updated. Notification sent.`);
                } else if (!lastStatus.sha) {
                  // 补全初始状态
                  let author = 'Unknown';
                  if (latestCommit.commit && latestCommit.commit.author) {
                    author = latestCommit.commit.author.name || 'Unknown';
                  }
                  const newStatus = JSON.stringify({ sha: latestSha, author });
                  await runDb("UPDATE targets SET last_status = ? WHERE id = ?", [newStatus, targetId]);
                }
              }
            } catch (err) {
              log('ERROR', `Error checking project ${identifier} update: ${err.message}`);
            }
          } else if (targetType === 'user') {
            const reposUrl = `https://api.github.com/users/${identifier}/repos?sort=pushed&per_page=100`;
            try {
              const res = await axios.get(reposUrl, options);
              if (res.status === 200) {
                const repos = res.data;
                const currentRepos = {};
                repos.forEach(repo => {
                  currentRepos[String(repo.id)] = repo.pushed_at || '';
                });

                const lastRepos = lastStatus.repos || {};
                const notificationsToSend = [];

                repos.forEach(repo => {
                  const repoId = String(repo.id);
                  const repoName = repo.full_name || '';
                  const pushed = repo.pushed_at || '';

                  if (Object.keys(lastRepos).length > 0) {
                    if (!lastRepos[repoId]) {
                      // 新仓库
                      notificationsToSend.push(repoName);
                    } else if (pushed !== lastRepos[repoId]) {
                      // 旧仓库新提交
                      notificationsToSend.push(repoName);
                    }
                  }
                });

                if (notificationsToSend.length > 0) {
                  for (const repoName of notificationsToSend) {
                    const msg = LANG_MESSAGES[lang]['update_user_notify']
                      .replace('{}', identifier)
                      .replace('{}', repoName);

                    for (const cid of pushIds) {
                      await sendMessageRateLimited(bot, cid, msg);
                    }
                  }

                  const newStatus = JSON.stringify({ repos: currentRepos });
                  await runDb("UPDATE targets SET last_status = ? WHERE id = ?", [newStatus, targetId]);
                  log('INFO', `User ${identifier} updated. Notification sent.`);
                } else if (Object.keys(lastRepos).length === 0 && Object.keys(currentRepos).length > 0) {
                  // 补全初始状态
                  const newStatus = JSON.stringify({ repos: currentRepos });
                  await runDb("UPDATE targets SET last_status = ? WHERE id = ?", [newStatus, targetId]);
                }
              }
            } catch (err) {
              log('ERROR', `Error checking user ${identifier} update: ${err.message}`);
            }
          }
        }
      }
    } catch (err) {
      log('ERROR', 'Error in github polling cycle', err.message);
    }

    // 响应式延时等待，每 10 秒唤醒一次，判断是否已经过去了 interval 分钟
    const targetInterval = parseInt(await getConfig('interval', '30'), 10);
    const timeToWait = targetInterval * 60 * 1000;
    const startTime = Date.now();
    
    while (Date.now() - startTime < timeToWait) {
      await new Promise(resolve => setTimeout(resolve, 10000));
      // 动态检测配置变化以重置等待
      const currentInterval = parseInt(await getConfig('interval', '30'), 10);
      if (currentInterval !== targetInterval) {
        log('INFO', `Interval changed from ${targetInterval} to ${currentInterval}. Resetting timer.`);
        break;
      }
    }
  }
}

// 启动数据库并运行
initDb();
