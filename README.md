# 小薯条福利社 · 礼物进度查询

本地可运行、后续可上线的粉丝礼物查询系统。粉丝用抖音号查询自己的礼物和物流进度；完整登记表只保存在服务器数据库里，不会整包下发到浏览器。

完整设计说明见 [DESIGN.md](DESIGN.md)。

## 已具备的功能

- 按抖音号查询各期礼物、待发货 / 待确认 / 物流单号
- 圆通 / 申通标记，申通单号用绿色显示
- 查询链接可分享，打开即可回到同一结果
- 单号复制、查不到时的提示
- 客服栀锦 / 莉莉 / 薯条码头铺的抖音号和主页链接
- 开放期内展示登记窗口，填写收集走 WPS 表单，填完回来查进度
- 管理端：登录、概览、搜索、补抖音号、改单号、导入 PDF/xlsx/csv、重新导入本地 PDF 目录、修改客服、登记窗口、WPS 表单链接和二维码
- 查询限流、管理接口鉴权
- 导入时丢弃隐藏姓名、隐藏号码等敏感列

## 本地启动

1. 安装 Node.js 22+、Python 3
2. 安装依赖：

```bash
npm install
python -m pip install -r requirements.txt
```

3. 复制 `.env.example` 为 `.env`，修改 `ADMIN_PASSWORD` 和 `SESSION_SECRET`
4. 导入你的 PDF：

```bash
python scripts/import_pdfs.py --src "你的PDF目录" --db ./data/gift.db
```

5. 启动：

```bash
npm start
```

浏览器打开 http://127.0.0.1:3780  
管理端：http://127.0.0.1:3780/#/admin

## 上线建议

- 用 Nginx / Caddy 反代，并开启 HTTPS
- 只暴露 3780 给反代，不要把 `data/gift.db` 放到静态目录
- 定期备份 `data/gift.db`
- 上线前更换管理口令
- 服务器需要同时安装 Node 和 Python（导入 PDF 时用）
- 部分历史表没有抖音号（例如众星成冕打榜、抽奖的隐藏信息页），这些记录无法被粉丝按抖音号查到，需要管理员后补抖音号

## 目录

- `server/` 接口与鉴权
- `public/` 查询页和管理页
- `scripts/import_pdfs.py` PDF 解析入库
- `data/gift.db` 本地数据库（勿公开）
