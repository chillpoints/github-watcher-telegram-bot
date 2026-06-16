#!/bin/bash

# 确保以 root 权限运行
if [ "$EUID" -ne 0 ]; then
  echo "❌ 请以 root 权限运行此脚本 (Please run as root, e.g., sudo bash deploy.sh)"
  exit 1
fi

# 检查并安装 whiptail & sqlite3 (Debian/Ubuntu)
apt-get update -qq
for pkg in whiptail sqlite3 curl; do
  if ! command -v $pkg &> /dev/null; then
    echo "正在安装必要工具 $pkg ..."
    apt-get install -y -qq $pkg &> /dev/null
  fi
done

# 定义基本变量
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB_PATH="${PROJECT_DIR}/data.db"
SERVICE_FILE="/etc/systemd/system/github-watcher-bot.service"

# Whiptail 标题设定
WT_TITLE="GitHub Watcher Bot 部署向导"

# 1. 欢迎界面
whiptail --title "$WT_TITLE" --msgbox \
"欢迎使用 GitHub 监控 Telegram Bot 部署向导！\n\n本脚本将帮助您在 1core 512MB 以上的 Debian/Ubuntu VPS 上一键式部署监控 Bot。\n\n请按回车键开始配置..." 15 60

# 2. 选择语言
LANG_CHOICE=$(whiptail --title "$WT_TITLE" --menu \
"请选择 Bot 的脚本语言实现 (为了轻量化及低内存消耗，推荐使用 Python)：" 15 60 2 \
"1" "Python 3.x (推荐，系统内置依赖最少)" \
"2" "Node.js (基于 Telegraf/Axios 的异步执行器)" 3>&1 1>&2 2>&3)

if [ $? -ne 0 ]; then
  echo "❌ 部署已取消。"
  exit 0
fi

# 3. 输入 Telegram Bot Token
BOT_TOKEN=$(whiptail --title "$WT_TITLE" --inputbox \
"请输入您的 Telegram Bot Token (可以通过 @BotFather 申请)：" 10 60 3>&1 1>&2 2>&3)

if [ $? -ne 0 ] || [ -z "$BOT_TOKEN" ]; then
  whiptail --title "$WT_TITLE" --errorbox "Token 不能为空，部署终止。" 10 60
  exit 1
fi

# 4. 输入推送 ID (支持多个)
PUSH_IDS=$(whiptail --title "$WT_TITLE" --inputbox \
"请输入消息推送的 Chat ID。\n如果是群组，通常以 - 开头 (例如: -10012345678)。\n支持输入多个 ID，请用英文逗号 ',' 分隔：" 12 60 3>&1 1>&2 2>&3)

if [ $? -ne 0 ] || [ -z "$PUSH_IDS" ]; then
  whiptail --title "$WT_TITLE" --errorbox "推送 ID 不能为空，部署终止。" 10 60
  exit 1
fi

# 5. 输入可选 GitHub Token
GITHUB_TOKEN=$(whiptail --title "$WT_TITLE" --inputbox \
"请输入您的 GitHub Personal Access Token (可选，留空则使用未授权 API，速率限制为 60次/小时。建议配置以提升限制至 5000次/小时)：" 12 60 3>&1 1>&2 2>&3)

# 6. 选择轮询间隔
INTERVAL_CHOICE=$(whiptail --title "$WT_TITLE" --menu \
"请选择 GitHub 项目及用户的检查更新间隔时间：" 15 60 4 \
"10" "每 10 分钟检查一次" \
"30" "每 30 分钟检查一次" \
"60" "每 1 小时检查一次" \
"custom" "自定义分钟数" 3>&1 1>&2 2>&3)

if [ $? -ne 0 ]; then
  echo "❌ 部署已取消。"
  exit 0
fi

if [ "$INTERVAL_CHOICE" = "custom" ]; then
  INTERVAL=$(whiptail --title "$WT_TITLE" --inputbox \
  "请输入自定义的轮询间隔时间 (整数，单位：分钟，最小为 1)：" 10 60 3>&1 1>&2 2>&3)
  if [ $? -ne 0 ] || [ -z "$INTERVAL" ]; then
    INTERVAL=30
  fi
else
  INTERVAL=$INTERVAL_CHOICE
fi

# 7. 选择推送语言
LANG_PUSH=$(whiptail --title "$WT_TITLE" --menu \
"请选择 Bot 推送消息的语言：" 15 60 2 \
"zh" "中文 (Chinese)" \
"en" "英文 (English)" 3>&1 1>&2 2>&3)

if [ $? -ne 0 ]; then
  LANG_PUSH="zh"
fi

# 8. 确认部署配置并开始安装
whiptail --title "$WT_TITLE" --yesno \
"配置完成！是否开始安装依赖并启动服务？" 10 60

if [ $? -ne 0 ]; then
  echo "❌ 部署已取消。"
  exit 0
fi

echo "============================================="
echo "⚙️ 开始部署进程，正在安装系统依赖..."
echo "============================================="

# 初始化 SQLite 数据库并写入初始配置
sqlite3 "$DB_PATH" "CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT);"
sqlite3 "$DB_PATH" "CREATE TABLE IF NOT EXISTS push_targets (chat_id TEXT PRIMARY KEY, added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);"
sqlite3 "$DB_PATH" "CREATE TABLE IF NOT EXISTS targets (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, identifier TEXT UNIQUE, last_status TEXT, added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);"

sqlite3 "$DB_PATH" "INSERT OR REPLACE INTO config (key, value) VALUES ('telegram_token', '${BOT_TOKEN}');"
sqlite3 "$DB_PATH" "INSERT OR REPLACE INTO config (key, value) VALUES ('interval', '${INTERVAL}');"
sqlite3 "$DB_PATH" "INSERT OR REPLACE INTO config (key, value) VALUES ('lang', '${LANG_PUSH}');"
sqlite3 "$DB_PATH" "INSERT OR REPLACE INTO config (key, value) VALUES ('github_token', '${GITHUB_TOKEN}');"

# 分割并写入推送目标 Chat ID
IFS=',' read -ra ADDR <<< "$PUSH_IDS"
for id in "${ADDR[@]}"; do
  trimmed_id=$(echo "$id" | xargs)
  sqlite3 "$DB_PATH" "INSERT OR IGNORE INTO push_targets (chat_id) VALUES ('${trimmed_id}');"
done

# 创建 Systemd Service 文件内容变量
START_CMD=""

if [ "$LANG_CHOICE" = "1" ]; then
  echo "🐍 正在配置 Python 环境..."
  apt-get install -y python3 python3-pip python3-venv &> /dev/null
  
  # 创建虚拟环境
  python3 -m venv "${PROJECT_DIR}/python/venv"
  source "${PROJECT_DIR}/python/venv/bin/activate"
  
  # 升级 pip 并安装依赖
  pip install --quiet --upgrade pip
  pip install --quiet -r "${PROJECT_DIR}/python/requirements.txt"
  deactivate
  
  START_CMD="${PROJECT_DIR}/python/venv/bin/python3 ${PROJECT_DIR}/python/bot.py"
  echo "✅ Python 环境配置完成！"
else
  echo "🟢 正在配置 Node.js 环境..."
  apt-get install -y nodejs npm &> /dev/null
  
  # 安装 package.json 依赖
  cd "${PROJECT_DIR}/nodejs" || exit 1
  npm install --loglevel=error
  cd "${PROJECT_DIR}" || exit 1
  
  START_CMD="/usr/bin/node ${PROJECT_DIR}/nodejs/bot.js"
  echo "✅ Node.js 环境配置完成！"
fi

# 9. 写入 systemd 服务
echo "⏳ 正在创建 systemd 守护服务..."

cat <<EOF > "$SERVICE_FILE"
[Unit]
Description=GitHub Watcher Telegram Bot Service
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=${PROJECT_DIR}
ExecStart=${START_CMD}
Restart=always
RestartSec=10
StandardOutput=syslog
StandardError=syslog
SyslogIdentifier=github-watcher-bot

[Install]
WantedBy=multi-user.target
EOF

# 重载并启动服务
systemctl daemon-reload
systemctl enable github-watcher-bot.service &> /dev/null
systemctl restart github-watcher-bot.service

# 10. 展示成功框
whiptail --title "$WT_TITLE" --msgbox \
"🎉 部署成功！\n\n已成功启动服务，并配置为开机自启。\n您可以运行以下命令查看服务运行日志：\njournalctl -u github-watcher-bot -f\n\n请在 Telegram 中向您的 Bot 发送 /start 指令开始监控 GitHub！" 15 60

echo "============================================="
echo "🎉 GitHub Watcher Bot 部署完成！"
echo "👉 服务状态："
systemctl status github-watcher-bot.service --no-pager
echo "============================================="
