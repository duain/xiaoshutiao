@echo off
cd /d %~dp0
if not exist .env (
  echo 请先复制 .env.example 为 .env，并修改管理口令
  pause
  exit /b 1
)
if not exist node_modules (
  echo 正在安装依赖...
  call npm install
)
if not exist data\gift.db (
  echo 正在导入 PDF...
  python scripts\import_pdfs.py --src "C:\Users\huangjiaqi\Desktop\【批量下载】2025年众星成冕嘉年华打榜等\徐来\快递单号查询" --db data\gift.db
)
echo 打开 http://127.0.0.1:3780
node server\index.js
pause
