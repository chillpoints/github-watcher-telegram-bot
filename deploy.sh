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
WT_TITLE="GitHub Watcher Bot 部署向导 (增强版)"

# 错误捕捉与重试机制包装函数
execute_with_retry() {
  local cmd="$1"
  local description="$2"
  
  while true; do
    echo "============================================="
    echo "⏳ 正在执行: $description ..."
    echo "============================================="
    eval "$cmd"
    
    if [ $? -eq 0 ]; then
      echo "✅ 成功: $description"
      break
    else
      # 弹出 TUI 错误对话框，询问用户重试或退出
      if ! whiptail --title "⚠️ 部署执行失败" \
                    --yes-button "重试此步骤 (Retry)" \
                    --no-button "取消部署 (Cancel)" \
                    --yesno "在执行以下步骤时失败：\n\n👉 [$description]\n\n原因通常为系统包冲突、网络不稳定或软件源不可达。\n是否重试该步骤？" 14 65; then
        echo "❌ 部署已由用户取消。"
        exit 1
      fi
    fi
  done
}

# 1. 欢迎界面
whiptail --title "$WT_TITLE" --msgbox \
"欢迎使用 GitHub 监控 Telegram Bot 部署向导！\n\n当前版本已集成以下增强特性：\n1. SQLite3 读写并发 WAL 模式\n2. 消息差异化推送队列与频率限制\n3. 受信用户管理员权限分级隔离\n4. 网络镜像源智能适配与容错重试\n\n请按回车键开始配置..." 18 60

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

# 8. 是否启用中国大陆镜像源加速
USE_MIRROR=$(whiptail --title "$WT_TITLE" --yesno \
"是否检测并使用中国大陆的 PyPI/NPM 镜像源进行网络加速？\n(若部署在国内 VPS 上，推荐启用以保障安装稳定性)" 12 60)
IF_USE_MIRROR=$?

# 9. 确认部署配置并开始安装
whiptail --title "$WT_TITLE" --yesno \
"配置完成！是否开始安装依赖并启动服务？" 10 60

if [ $? -ne 0 ]; then
  echo "❌ 部署已取消。"
  exit 0
fi

# =========================================================
# 安装与配置流程 (带重试与镜像逻辑)
# =========================================================

# 初始化 SQLite 数据库并写入初始配置
execute_with_retry "sqlite3 \"$DB_PATH\" \"CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT);\"" "创建数据库 config 配置表"
execute_with_retry "sqlite3 \"$DB_PATH\" \"CREATE TABLE IF NOT EXISTS push_targets (chat_id TEXT PRIMARY KEY, added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);\"" "创建数据库 push_targets 推送表"
execute_with_retry "sqlite3 \"$DB_PATH\" \"CREATE TABLE IF NOT EXISTS targets (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, identifier TEXT UNIQUE, last_status TEXT, added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);\"" "创建数据库 targets 监控目标表"

# 开启 SQLite 数据库的 WAL 模式 (优化 1)
execute_with_retry "sqlite3 \"$DB_PATH\" \"PRAGMA journal_mode=WAL;\"" "配置 SQLite 并发 WAL 性能优化模式"

execute_with_retry "sqlite3 \"$DB_PATH\" \"INSERT OR REPLACE INTO config (key, value) VALUES ('telegram_token', '${BOT_TOKEN}');\"" "写入 Bot Token 配置"
execute_with_retry "sqlite3 \"$DB_PATH\" \"INSERT OR REPLACE INTO config (key, value) VALUES ('interval', '${INTERVAL}');\"" "写入检查间隔配置"
execute_with_retry "sqlite3 \"$DB_PATH\" \"INSERT OR REPLACE INTO config (key, value) VALUES ('lang', '${LANG_PUSH}');\"" "写入消息语言配置"
execute_with_retry "sqlite3 \"$DB_PATH\" \"INSERT OR REPLACE INTO config (key, value) VALUES ('github_token', '${GITHUB_TOKEN}');\"" "写入 GitHub Token 配置"

# 分割并写入推送目标 Chat ID，提取第一个作为管理员 admin_id (优化 2)
IFS=',' read -ra ADDR <<< "$PUSH_IDS"
ADMIN_ID=""
if [ ${#ADDR[@]} -gt 0 ]; then
  ADMIN_ID=$(echo "${ADDR[0]}" | xargs)
fi
execute_with_retry "sqlite3 \"$DB_PATH\" \"INSERT OR REPLACE INTO config (key, value) VALUES ('admin_id', '${ADMIN_ID}');\"" "配置 Bot 管理员 ID"

for id in "${ADDR[@]}"; do
  trimmed_id=$(echo "$id" | xargs)
  execute_with_retry "sqlite3 \"$DB_PATH\" \"INSERT OR IGNORE INTO push_targets (chat_id) VALUES ('${trimmed_id}');\"" "添加接收 Chat ID [${trimmed_id}]"
done

# 创建 Systemd Service 文件内容变量
START_CMD=""

if [ "$LANG_CHOICE" = "1" ]; then
  # =========================================================
  # Python 部署逻辑
  # =========================================================
  execute_with_retry "apt-get install -y python3 python3-pip python3-venv" "系统安装 Python3 核心包与虚拟环境组件"
  
  # 创建虚拟环境
  execute_with_retry "python3 -m venv \"${PROJECT_DIR}/python/venv\"" "创建 Python 专属虚拟环境"
  
  # 镜像源处理 (优化 4)
  PIP_OPT=""
  if [ $IF_USE_MIRROR -eq 0 ]; then
    PIP_OPT="-i https://pypi.tuna.tsinghua.edu.cn/simple"
    echo "✨ 已配置使用清华大学 PyPI 镜像源加速..."
  fi
  
  # 升级 pip 并安装依赖
  execute_with_retry "\"${PROJECT_DIR}/python/venv/bin/pip\" install $PIP_OPT --quiet --upgrade pip" "升级虚拟环境 pip 包管理器"
  execute_with_retry "\"${PROJECT_DIR}/python/venv/bin/pip\" install $PIP_OPT --quiet -r \"${PROJECT_DIR}/python/requirements.txt\"" "通过 pip 安装 Python 依赖包 (pyTelegramBotAPI, requests)"
  
  START_CMD="${PROJECT_DIR}/python/venv/bin/python3 ${PROJECT_DIR}/python/bot.py"
  echo "✅ Python 环境配置完成！"
else
  # =========================================================
  # Node.js 部署逻辑
  # =========================================================
  execute_with_retry "apt-get install -y nodejs npm" "系统安装 Node.js 及 npm 包管理工具"
  
  # 镜像源处理 (优化 4)
  if [ $IF_USE_MIRROR -eq 0 ]; then
    execute_with_retry "npm config set registry https://registry.npmmirror.com" "配置 npm 淘宝镜像源以加速模块下载"
  fi
  
  # 安装 package.json 依赖
  cd "${PROJECT_DIR}/nodejs" || exit 1
  execute_with_retry "npm install --loglevel=error" "使用 npm 安装 Node 项目依赖 (Telegraf, Axios, SQLite3)"
  cd "${PROJECT_DIR}" || exit 1
  
  START_CMD="/usr/bin/node ${PROJECT_DIR}/nodejs/bot.js"
  echo "✅ Node.js 环境配置完成！"
fi

# 10. 写入 systemd 服务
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
execute_with_retry "systemctl daemon-reload" "重载 systemd 守护配置"
execute_with_retry "systemctl enable github-watcher-bot.service" "启用 Bot 服务开机自启"
execute_with_retry "systemctl restart github-watcher-bot.service" "重启动并运行 Bot 服务"

# 11. 展示成功框
whiptail --title "$WT_TITLE" --msgbox \
"🎉 部署成功！\n\n已成功启动服务，并配置为开机自启。\n您可以运行以下命令查看服务运行日志：\njournalctl -u github-watcher-bot -f\n\n您的管理员 Chat ID 为：${ADMIN_ID}\n请在 Telegram 中向您的 Bot 发送 /start 指令开始监控 GitHub！" 18 60

echo "============================================="
echo "🎉 GitHub Watcher Bot 部署及优化配置完成！"
echo "👉 当前服务状态："
systemctl status github-watcher-bot.service --no-pager
echo "============================================="
