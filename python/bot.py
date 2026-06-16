import os
import sys
import time
import json
import sqlite3
import logging
import threading
import requests
import telebot

# 配置日志
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(levelname)s - [%(filename)s:%(lineno)d] - %(message)s',
    handlers=[
        logging.StreamHandler(sys.stdout)
    ]
)
logger = logging.getLogger(__name__)

# 获取数据库路径 (当前目录或上一级目录中的 data.db)
DB_PATH = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'data.db'))

def get_db_conn():
    conn = sqlite3.connect(DB_PATH, timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL;")
    except Exception as e:
        logger.error(f"Failed to set WAL mode: {e}")
    return conn

def init_db():
    conn = get_db_conn()
    cursor = conn.cursor()
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS config (
            key TEXT PRIMARY KEY,
            value TEXT
        )
    ''')
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS push_targets (
            chat_id TEXT PRIMARY KEY,
            added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    ''')
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS targets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            type TEXT,
            identifier TEXT UNIQUE,
            last_status TEXT,
            added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    ''')
    
    # 写入默认配置
    cursor.execute("INSERT OR IGNORE INTO config (key, value) VALUES ('interval', '30')")
    cursor.execute("INSERT OR IGNORE INTO config (key, value) VALUES ('lang', 'zh')")
    cursor.execute("INSERT OR IGNORE INTO config (key, value) VALUES ('github_token', '')")
    cursor.execute("INSERT OR IGNORE INTO config (key, value) VALUES ('admin_id', '')")
    
    conn.commit()
    conn.close()
    logger.info("Database initialized successfully.")

# 初始化数据库
init_db()

# 从数据库读取全局配置
def get_config(key, default=''):
    conn = get_db_conn()
    cursor = conn.cursor()
    cursor.execute("SELECT value FROM config WHERE key = ?", (key,))
    row = cursor.fetchone()
    conn.close()
    return row['value'] if row else default

def set_config(key, value):
    conn = get_db_conn()
    cursor = conn.cursor()
    cursor.execute("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)", (key, str(value)))
    conn.commit()
    conn.close()

def get_push_targets():
    conn = get_db_conn()
    cursor = conn.cursor()
    cursor.execute("SELECT chat_id FROM push_targets")
    rows = cursor.fetchall()
    conn.close()
    return [row['chat_id'] for row in rows]

def add_push_target(chat_id):
    conn = get_db_conn()
    cursor = conn.cursor()
    try:
        cursor.execute("INSERT OR IGNORE INTO push_targets (chat_id) VALUES (?)", (str(chat_id),))
        conn.commit()
        return True
    except Exception as e:
        logger.error(f"Error adding push target: {e}")
        return False
    finally:
        conn.close()

def remove_push_target(chat_id):
    conn = get_db_conn()
    cursor = conn.cursor()
    try:
        cursor.execute("DELETE FROM push_targets WHERE chat_id = ?", (str(chat_id),))
        conn.commit()
        return True
    except Exception as e:
        logger.error(f"Error removing push target: {e}")
        return False
    finally:
        conn.close()

# 语言翻译映射
LANG_MESSAGES = {
    'zh': {
        'unauthorized': "⚠️ 未授权的会话。请在部署脚本中添加此 Chat ID 以启用监控推送：`{}`",
        'add_usage': "💡 使用方法: `/add GitHub链接`\n例如:\n`/add https://github.com/owner/repo` (监控项目)\n`/add https://github.com/username` (监控用户)",
        'invalid_url': "❌ 无效的 GitHub 链接。请输入项目链接或用户主页链接。",
        'checking': "🔍 正在向 GitHub 验证该目标，请稍候...",
        'verify_failed': "❌ 验证失败。目标不存在，或者 GitHub API 速率受到限制。",
        'already_exists': "ℹ️ 该目标已在监控列表中。",
        'add_success': "✅ 成功添加监控！\n类型: {}\n目标: {}",
        'config_title': "⚙️ *Bot 当前配置*：\n\n- 轮询间隔: `{}分钟`\n- 推送语言: `{}`\n- GitHub Token: `{}`\n- 已授权 Chat ID 列表:\n{}",
        'config_usage': "💡 *配置修改说明*:\n使用 `/config <键> <值>` 修改配置:\n- `/config interval <分钟数>` (设置轮询间隔，最小 1 分钟)\n- `/config lang <zh/en>` (设置推送语言)\n- `/config github_token <your_token>` (设置 GitHub Token，输入 `clear` 清除)\n- `/config add_chat <id>` (添加推送 ID)\n- `/config del_chat <id>` (删除推送 ID)",
        'config_success': "✅ 配置 `{}` 已更新为 `{}`",
        'config_invalid': "❌ 无效的配置项或配置值。",
        'chat_added': "✅ 推送 ID `{}` 已成功添加。",
        'chat_deleted': "✅ 推送 ID `{}` 已成功删除。",
        'no_users': "ℹ️ 当前未监控任何 GitHub 用户。使用 `/add` 来监控用户。",
        'no_projects': "ℹ️ 当前未监控任何 GitHub 项目。使用 `/add` 来监控项目。",
        'user_list': "👤 *当前监控的 GitHub 用户列表*:\n\n{}\n\n💡 提示: 发送 `/user delete <用户名>` 可以取消监控该用户。",
        'project_list': "📦 *当前监控的 GitHub 项目列表*:\n\n{}\n\n💡 提示: 发送 `/project delete <所有者/仓库>` 可以取消监控该项目。",
        'delete_success': "🗑️ 已成功取消对 {} `{}` 的监控。",
        'delete_not_found': "❌ 未在监控列表中找到该目标。",
        'update_project_notify': "📢 *GitHub 项目更新*:\n用户 `{}` 提交了项目 `{}` 的新更新。",
        'update_user_notify': "📢 *GitHub 用户活动*:\n用户 `{}` 提交了项目 `{}` 的新更新。",
        'only_admin': "⚠️ 权限不足。只有管理员 (Admin ID: `{}`) 有权执行此配置指令。"
    },
    'en': {
        'unauthorized': "⚠️ Unauthorized session. Please add this Chat ID in the deployment script to enable push notifications: `{}`",
        'add_usage': "💡 Usage: `/add <GitHub_URL>`\nExample:\n`/add https://github.com/owner/repo` (Monitor Project)\n`/add https://github.com/username` (Monitor User)",
        'invalid_url': "❌ Invalid GitHub link. Please enter a valid repository or user profile URL.",
        'checking': "🔍 Verifying target with GitHub, please wait...",
        'verify_failed': "❌ Verification failed. Target does not exist, or GitHub API rate limit exceeded.",
        'already_exists': "ℹ️ This target is already being monitored.",
        'add_success': "✅ Successfully added target!\nType: {}\nTarget: {}",
        'config_title': "⚙️ *Bot Current Configuration*:\n\n- Interval: `{} minutes`\n- Push Language: `{}`\n- GitHub Token: `{}`\n- Authorized Chat IDs:\n{}",
        'config_usage': "💡 *Configuration Help*:\nUse `/config <key> <value>` to update:\n- `/config interval <minutes>` (Set check interval, min 1)\n- `/config lang <zh/en>` (Set push language)\n- `/config github_token <your_token>` (Set GitHub Token, use `clear` to remove)\n- `/config add_chat <id>` (Add push chat ID)\n- `/config del_chat <id>` (Remove push chat ID)",
        'config_success': "✅ Configuration `{}` updated to `{}`",
        'config_invalid': "❌ Invalid configuration key or value.",
        'chat_added': "✅ Push Chat ID `{}` added successfully.",
        'chat_deleted': "✅ Push Chat ID `{}` removed successfully.",
        'no_users': "ℹ️ No GitHub users currently monitored. Use `/add` to monitor a user.",
        'no_projects': "ℹ️ No GitHub projects currently monitored. Use `/add` to monitor a project.",
        'user_list': "👤 *Monitored GitHub Users*:\n\n{}\n\n💡 Tip: Send `/user delete <username>` to stop monitoring.",
        'project_list': "📦 *Monitored GitHub Projects*:\n\n{}\n\n💡 Tip: Send `/project delete <owner/repo>` to stop monitoring.",
        'delete_success': "🗑️ Successfully stopped monitoring {} `{}`.",
        'delete_not_found': "❌ Target not found in the monitored list.",
        'update_project_notify': "📢 *GitHub Project Update*:\nUser `{}` pushed new updates to `{}`.",
        'update_user_notify': "📢 *GitHub User Activity*:\nUser `{}` pushed new updates to `{}`.",
        'only_admin': "⚠️ Permission denied. Only the administrator (Admin ID: `{}`) is authorized to execute this command."
    }
}

def get_msg(key, chat_id=None):
    # 根据数据库配置的语言获取消息模板
    lang = get_config('lang', 'zh')
    if lang not in LANG_MESSAGES:
        lang = 'zh'
    return LANG_MESSAGES[lang].get(key, '')

# 权限校验装饰器
def check_auth(func):
    def wrapper(message, *args, **kwargs):
        chat_id = str(message.chat.id)
        authorized_ids = get_push_targets()
        
        # 兼容处理：如果数据库中没有任何授权ID（可能是首次运行配置出错），允许当前指令通过并自动加为管理员
        if not authorized_ids:
            add_push_target(chat_id)
            authorized_ids = [chat_id]
            logger.info(f"Automatically added first chat_id {chat_id} as authorized target.")
            
        if chat_id not in authorized_ids:
            # 尝试私发未授权提醒
            try:
                bot.reply_to(message, get_msg('unauthorized').format(chat_id), parse_mode='Markdown')
            except Exception as e:
                logger.error(f"Failed to send unauthorized notification to {chat_id}: {e}")
            return
        return func(message, *args, **kwargs)
    return wrapper

# 管理员鉴权装饰器
def check_admin(func):
    def wrapper(message, *args, **kwargs):
        chat_id = str(message.chat.id)
        admin_id = get_config('admin_id')
        # 若数据库中没有设置 admin_id，自动以第一个访问敏感指令的授权用户作为管理员
        if not admin_id:
            set_config('admin_id', chat_id)
            admin_id = chat_id
            logger.info(f"Automatically configured admin_id as {chat_id}")
            
        if chat_id != admin_id:
            try:
                bot.reply_to(message, get_msg('only_admin').format(admin_id), parse_mode='Markdown')
            except Exception as e:
                logger.error(f"Failed to send only_admin notification to {chat_id}: {e}")
            return
        return func(message, *args, **kwargs)
    return wrapper

# 初始化 Bot
telegram_token = get_config('telegram_token')
if not telegram_token:
    logger.error("telegram_token is empty in database. Please configure it in database first.")
    sys.exit(1)

bot = telebot.TeleBot(telegram_token)

# 差异化延迟消息推送，防止触发 Telegram API 速率限制
def send_message_rate_limited(chat_id, msg):
    try:
        bot.send_message(chat_id, msg, parse_mode='Markdown')
        if str(chat_id).startswith('-'):
            time.sleep(1.5)  # 群组推送间隔 1.5 秒
        else:
            time.sleep(0.2)  # 私聊推送间隔 0.2 秒
    except Exception as send_err:
        logger.error(f"Error sending msg to {chat_id}: {send_err}")

# 解析 GitHub 链接
def parse_github_url(url):
    url = url.strip().strip('/')
    # 移除可能的前缀
    for prefix in ['https://github.com/', 'http://github.com/', 'github.com/']:
        if url.lower().startswith(prefix):
            url = url[len(prefix):]
            break
            
    parts = [p for p in url.split('/') if p]
    if len(parts) >= 2:
        return 'project', f"{parts[0]}/{parts[1]}"
    elif len(parts) == 1:
        return 'user', parts[0]
    return None, None

# 获取 GitHub API 请求 Headers
def get_github_headers():
    token = get_config('github_token')
    headers = {
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'GitHub-Watcher-Telegram-Bot'
    }
    if token and token.strip() and token.lower() != 'clear':
        headers['Authorization'] = f"token {token.strip()}"
    return headers

# 验证目标是否存在并获取初始状态
def verify_and_get_status(target_type, identifier):
    headers = get_github_headers()
    if target_type == 'project':
        # 验证项目并获取最新 commit
        repo_url = f"https://api.github.com/repos/{identifier}"
        commits_url = f"https://api.github.com/repos/{identifier}/commits?per_page=1"
        try:
            r = requests.get(repo_url, headers=headers, timeout=10)
            if r.status_code != 200:
                return None
                
            r_commits = requests.get(commits_url, headers=headers, timeout=10)
            if r_commits.status_code == 200:
                commits = r_commits.json()
                if commits and len(commits) > 0:
                    latest_commit = commits[0]
                    author = "Unknown"
                    if 'commit' in latest_commit and 'author' in latest_commit['commit']:
                        author = latest_commit['commit']['author'].get('name', 'Unknown')
                    elif 'author' in latest_commit and latest_commit['author']:
                        author = latest_commit['author'].get('login', 'Unknown')
                    return json.dumps({
                        'sha': latest_commit.get('sha', ''),
                        'author': author
                    })
            # 如果没有 commit (空仓库)
            return json.dumps({'sha': '', 'author': 'None'})
        except Exception as e:
            logger.error(f"Error verifying project {identifier}: {e}")
            return None
    else:
        # 验证用户并获取所有仓库的最新 pushed_at
        user_url = f"https://api.github.com/users/{identifier}"
        repos_url = f"https://api.github.com/users/{identifier}/repos?sort=pushed&per_page=100"
        try:
            r = requests.get(user_url, headers=headers, timeout=10)
            if r.status_code != 200:
                return None
                
            r_repos = requests.get(repos_url, headers=headers, timeout=10)
            if r_repos.status_code == 200:
                repos = r_repos.json()
                repo_status = {}
                for repo in repos:
                    repo_id = str(repo.get('id'))
                    pushed_at = repo.get('pushed_at', '')
                    repo_status[repo_id] = pushed_at
                return json.dumps({'repos': repo_status})
            return json.dumps({'repos': {}})
        except Exception as e:
            logger.error(f"Error verifying user {identifier}: {e}")
            return None

# 命令处理器
@bot.message_handler(commands=['start', 'help'])
@check_auth
def send_welcome(message):
    lang = get_config('lang', 'zh')
    if lang == 'zh':
        welcome_text = (
            "👋 欢迎使用 GitHub 监控机器人！\n\n"
            "本机器人可以帮您实时监控 GitHub 项目和用户动态。\n\n"
            "📋 *主要命令*:\n"
            "🔹 `/add <链接>` - 添加监控（支持项目或用户链接）\n"
            "🔹 `/user` - 查看并管理监控的用户列表\n"
            "🔹 `/project` - 查看并管理监控的项目列表\n"
            "🔹 `/config` - 查看并修改 Bot 设置"
        )
    else:
        welcome_text = (
            "👋 Welcome to GitHub Watcher Bot!\n\n"
            "I can help you monitor GitHub repositories and user updates in real-time.\n\n"
            "📋 *Core Commands*:\n"
            "🔹 `/add <URL>` - Add a target to monitor (project or user URL)\n"
            "🔹 `/user` - View and manage monitored users\n"
            "🔹 `/project` - View and manage monitored projects\n"
            "🔹 `/config` - View and update Bot configurations"
        )
    bot.reply_to(message, welcome_text, parse_mode='Markdown')

@bot.message_handler(commands=['add'])
@check_auth
@check_admin
def add_target(message):
    args = telebot.util.extract_arguments(message.text)
    if not args:
        bot.reply_to(message, get_msg('add_usage'), parse_mode='Markdown')
        return
        
    target_type, identifier = parse_github_url(args)
    if not target_type or not identifier:
        bot.reply_to(message, get_msg('invalid_url'))
        return
        
    # 检查是否已经存在
    conn = get_db_conn()
    cursor = conn.cursor()
    cursor.execute("SELECT id FROM targets WHERE type = ? AND identifier = ?", (target_type, identifier))
    exists = cursor.fetchone()
    if exists:
        conn.close()
        bot.reply_to(message, get_msg('already_exists'))
        return
        
    # 发送“验证中”
    checking_msg = bot.reply_to(message, get_msg('checking'))
    
    # 异步验证并保存，防止卡死 bot 回应
    def do_verify_and_save():
        initial_status = verify_and_get_status(target_type, identifier)
        if initial_status is None:
            bot.edit_message_text(get_msg('verify_failed'), chat_id=message.chat.id, message_id=checking_msg.message_id)
            return
            
        # 写入数据库
        db_conn = get_db_conn()
        db_cursor = db_conn.cursor()
        try:
            db_cursor.execute(
                "INSERT INTO targets (type, identifier, last_status) VALUES (?, ?, ?)",
                (target_type, identifier, initial_status)
            )
            db_conn.commit()
            type_str = "项目 (Project)" if target_type == 'project' else "用户 (User)"
            bot.edit_message_text(
                get_msg('add_success').format(type_str, identifier),
                chat_id=message.chat.id,
                message_id=checking_msg.message_id
            )
        except Exception as err:
            logger.error(f"Database insertion error: {err}")
            bot.edit_message_text("❌ 数据库写入失败。", chat_id=message.chat.id, message_id=checking_msg.message_id)
        finally:
            db_conn.close()
            
    threading.Thread(target=do_verify_and_save).start()

@bot.message_handler(commands=['config'])
@check_auth
@check_admin
def show_or_set_config(message):
    args = telebot.util.extract_arguments(message.text)
    if not args:
        # 显示当前配置
        interval = get_config('interval', '30')
        lang = get_config('lang', 'zh')
        token = get_config('github_token', '')
        token_status = "已配置 (Configured)" if (token and token != 'clear') else "未配置 (Not Configured)"
        
        chat_list = get_push_targets()
        chats_str = "\n".join([f"- `{cid}`" for cid in chat_list])
        
        bot.reply_to(
            message,
            get_msg('config_title').format(interval, lang, token_status, chats_str) + "\n\n" + get_msg('config_usage'),
            parse_mode='Markdown'
        )
        return
        
    # 解析参数设置配置
    parts = args.split(maxsplit=1)
    if len(parts) < 2:
        bot.reply_to(message, get_msg('config_invalid'))
        return
        
    key, val = parts[0].strip().lower(), parts[1].strip()
    
    if key == 'interval':
        try:
            val_int = int(val)
            if val_int < 1:
                raise ValueError()
            set_config('interval', str(val_int))
            bot.reply_to(message, get_msg('config_success').format('interval', val))
        except ValueError:
            bot.reply_to(message, "❌ 间隔时间必须是大于等于 1 的整数 (分钟)。")
            
    elif key == 'lang':
        if val in ['zh', 'en']:
            set_config('lang', val)
            bot.reply_to(message, get_msg('config_success').format('lang', val))
        else:
            bot.reply_to(message, "❌ 语言仅支持 `zh` (中文) 或 `en` (English)。")
            
    elif key == 'github_token':
        set_config('github_token', val)
        mask = "Cleared" if val == 'clear' else (val[:6] + "..." if len(val) > 6 else "***")
        bot.reply_to(message, get_msg('config_success').format('github_token', mask))
        
    elif key == 'add_chat':
        if add_push_target(val):
            bot.reply_to(message, get_msg('chat_added').format(val))
        else:
            bot.reply_to(message, "❌ 添加推送 ID 失败。")
            
    elif key == 'del_chat':
        if remove_push_target(val):
            bot.reply_to(message, get_msg('chat_deleted').format(val))
        else:
            bot.reply_to(message, "❌ 删除推送 ID 失败。")
    else:
        bot.reply_to(message, get_msg('config_invalid'))

@bot.message_handler(commands=['user'])
@check_auth
@check_admin
def manage_user(message):
    args = telebot.util.extract_arguments(message.text)
    conn = get_db_conn()
    cursor = conn.cursor()
    
    if args:
        parts = args.split(maxsplit=1)
        if len(parts) >= 2 and parts[0].lower() in ['del', 'delete']:
            target_user = parts[1].strip()
            cursor.execute("DELETE FROM targets WHERE type = 'user' AND identifier = ?", (target_user,))
            conn.commit()
            if cursor.rowcount > 0:
                bot.reply_to(message, get_msg('delete_success').format("用户", target_user))
            else:
                bot.reply_to(message, get_msg('delete_not_found'))
            conn.close()
            return
            
    # 列出用户列表
    cursor.execute("SELECT identifier, added_at FROM targets WHERE type = 'user' ORDER BY added_at DESC")
    rows = cursor.fetchall()
    conn.close()
    
    if not rows:
        bot.reply_to(message, get_msg('no_users'))
        return
        
    user_lines = []
    for idx, row in enumerate(rows, 1):
        user_lines.append(f"{idx}. [{row['identifier']}](https://github.com/{row['identifier']}) (添加于: {row['added_at'][:16]})")
        
    bot.reply_to(message, get_msg('user_list').format("\n".join(user_lines)), parse_mode='Markdown', disable_web_page_preview=True)

@bot.message_handler(commands=['project'])
@check_auth
@check_admin
def manage_project(message):
    args = telebot.util.extract_arguments(message.text)
    conn = get_db_conn()
    cursor = conn.cursor()
    
    if args:
        parts = args.split(maxsplit=1)
        if len(parts) >= 2 and parts[0].lower() in ['del', 'delete']:
            target_proj = parts[1].strip()
            cursor.execute("DELETE FROM targets WHERE type = 'project' AND identifier = ?", (target_proj,))
            conn.commit()
            if cursor.rowcount > 0:
                bot.reply_to(message, get_msg('delete_success').format("项目", target_proj))
            else:
                bot.reply_to(message, get_msg('delete_not_found'))
            conn.close()
            return
            
    # 列出项目列表
    cursor.execute("SELECT identifier, added_at FROM targets WHERE type = 'project' ORDER BY added_at DESC")
    rows = cursor.fetchall()
    conn.close()
    
    if not rows:
        bot.reply_to(message, get_msg('no_projects'))
        return
        
    proj_lines = []
    for idx, row in enumerate(rows, 1):
        proj_lines.append(f"{idx}. [{row['identifier']}](https://github.com/{row['identifier']}) (添加于: {row['added_at'][:16]})")
        
    bot.reply_to(message, get_msg('project_list').format("\n".join(proj_lines)), parse_mode='Markdown', disable_web_page_preview=True)

# 轮询 GitHub 更新的线程逻辑
def github_polling_worker():
    logger.info("GitHub polling worker thread started.")
    
    while True:
        try:
            # 获取当前最新的配置和监控列表
            interval = int(get_config('interval', '30'))
            lang = get_config('lang', 'zh')
            push_ids = get_push_targets()
            
            if not push_ids:
                logger.info("No authorized chat IDs. Skipping check cycle.")
            else:
                conn = get_db_conn()
                cursor = conn.cursor()
                cursor.execute("SELECT id, type, identifier, last_status FROM targets")
                targets = cursor.fetchall()
                conn.close()
                
                headers = get_github_headers()
                
                for target in targets:
                    target_id = target['id']
                    target_type = target['type']
                    identifier = target['identifier']
                    last_status_raw = target['last_status']
                    
                    try:
                        last_status = json.loads(last_status_raw) if last_status_raw else {}
                    except Exception:
                        last_status = {}
                        
                    if target_type == 'project':
                        # 检查项目更新
                        commits_url = f"https://api.github.com/repos/{identifier}/commits?per_page=1"
                        try:
                            r = requests.get(commits_url, headers=headers, timeout=10)
                            if r.status_code == 200:
                                commits = r.json()
                                if commits and len(commits) > 0:
                                    latest_commit = commits[0]
                                    latest_sha = latest_commit.get('sha', '')
                                    
                                    # 如果 SHA 发生改变，推送更新
                                    if last_status.get('sha') and latest_sha != last_status.get('sha'):
                                        author = "Unknown"
                                        if 'commit' in latest_commit and 'author' in latest_commit['commit']:
                                            author = latest_commit['commit']['author'].get('name', 'Unknown')
                                        elif 'author' in latest_commit and latest_commit['author']:
                                            author = latest_commit['author'].get('login', 'Unknown')
                                            
                                        # 触发推送通知
                                        msg = LANG_MESSAGES[lang]['update_project_notify'].format(author, identifier)
                                        for chat_id in push_ids:
                                            send_message_rate_limited(chat_id, msg)
                                                
                                        # 更新数据库
                                        new_status = json.dumps({'sha': latest_sha, 'author': author})
                                        conn_update = get_db_conn()
                                        cursor_update = conn_update.cursor()
                                        cursor_update.execute(
                                            "UPDATE targets SET last_status = ? WHERE id = ?",
                                            (new_status, target_id)
                                        )
                                        conn_update.commit()
                                        conn_update.close()
                                        logger.info(f"Project {identifier} updated. Notification sent.")
                                    elif not last_status.get('sha'):
                                        # 补全初始状态
                                        author = "Unknown"
                                        if 'commit' in latest_commit and 'author' in latest_commit['commit']:
                                            author = latest_commit['commit']['author'].get('name', 'Unknown')
                                        new_status = json.dumps({'sha': latest_sha, 'author': author})
                                        conn_update = get_db_conn()
                                        cursor_update = conn_update.cursor()
                                        cursor_update.execute(
                                            "UPDATE targets SET last_status = ? WHERE id = ?",
                                            (new_status, target_id)
                                        )
                                        conn_update.commit()
                                        conn_update.close()
                        except Exception as e:
                            logger.error(f"Error checking project {identifier} update: {e}")
                            
                    elif target_type == 'user':
                        # 检查用户所有公开项目的 pushed_at 更新
                        repos_url = f"https://api.github.com/users/{identifier}/repos?sort=pushed&per_page=100"
                        try:
                            r = requests.get(repos_url, headers=headers, timeout=10)
                            if r.status_code == 200:
                                repos = r.json()
                                current_repos = {str(repo['id']): repo.get('pushed_at', '') for repo in repos}
                                last_repos = last_status.get('repos', {})
                                
                                notifications_to_send = []
                                
                                for repo in repos:
                                    repo_id = str(repo['id'])
                                    repo_name = repo.get('full_name', '')
                                    pushed_at = repo.get('pushed_at', '')
                                    
                                    # 两种推送更新的触发情况：
                                    # 1. 之前不存在该仓库的记录，表示新创建了仓库（且排除初始状态完全为空的导入期）
                                    # 2. 之前存在仓库，但 pushed_at 发生了变动
                                    if last_repos:
                                        if repo_id not in last_repos:
                                            # 新仓库
                                            notifications_to_send.append(repo_name)
                                        elif pushed_at != last_repos.get(repo_id):
                                            # 旧仓库有新提交
                                            notifications_to_send.append(repo_name)
                                            
                                # 触发通知
                                if notifications_to_send:
                                    # 合并推送或者单条推送，这里逐个推送
                                    for repo_name in notifications_to_send:
                                        msg = LANG_MESSAGES[lang]['update_user_notify'].format(identifier, repo_name)
                                        for chat_id in push_ids:
                                            send_message_rate_limited(chat_id, msg)
                                                
                                    # 更新数据库
                                    new_status = json.dumps({'repos': current_repos})
                                    conn_update = get_db_conn()
                                    cursor_update = conn_update.cursor()
                                    cursor_update.execute(
                                        "UPDATE targets SET last_status = ? WHERE id = ?",
                                        (new_status, target_id)
                                    )
                                    conn_update.commit()
                                    conn_update.close()
                                    logger.info(f"User {identifier} updated. Notification sent.")
                                elif not last_repos and current_repos:
                                    # 补全初始状态
                                    new_status = json.dumps({'repos': current_repos})
                                    conn_update = get_db_conn()
                                    cursor_update = conn_update.cursor()
                                    cursor_update.execute(
                                        "UPDATE targets SET last_status = ? WHERE id = ?",
                                        (new_status, target_id)
                                    )
                                    conn_update.commit()
                                    conn_update.close()
                        except Exception as e:
                            logger.error(f"Error checking user {identifier} update: {e}")
                            
        except Exception as e:
            logger.error(f"Error in github polling loop: {e}")
            
        # 响应式延时等待，每 10 秒唤醒一次，判断是否已经过去了 interval 分钟
        time_to_wait = interval * 60
        elapsed = 0
        while elapsed < time_to_wait:
            time.sleep(10)
            elapsed += 10
            # 动态检查 interval 是否被改变，防止在长等待期间 interval 被改小了却要继续等待旧时间
            try:
                current_interval = int(get_config('interval', '30'))
                if current_interval != interval:
                    logger.info(f"Interval config changed from {interval} to {current_interval}. Resetting wait timer.")
                    break
            except Exception:
                pass

if __name__ == '__main__':
    # 启动 GitHub 轮询后台线程
    polling_thread = threading.Thread(target=github_polling_worker, daemon=True)
    polling_thread.start()
    
    # 启动 Telegram Bot Polling (主线程)
    logger.info("Bot is starting polling...")
    while True:
        try:
            bot.polling(non_stop=True, timeout=60)
        except Exception as err:
            logger.error(f"Bot polling crash. Restarting in 5s. Error: {err}")
            time.sleep(5)
