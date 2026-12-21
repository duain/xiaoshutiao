#!/usr/bin/env python3
"""Parse gift shipping PDFs into SQLite. Hidden name/phone columns are never imported."""
from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from collections import defaultdict
from datetime import datetime
from pathlib import Path

import pymupdf

TRACK_RE = re.compile(r"^(?:[A-Za-z]{2,4}\d{6,}|\d{10,}|YTD\d+)$")
MASKED_PHONE_RE = re.compile(r"\d{3}\*{2,}\d{2,}")
SKIP_HEADERS = {"隐藏姓名", "隐藏号码", "隐藏手机", "电话", "地址", "收件人"}
HEADER_ALIASES = {
    "序号": "seq",
    "物流单号": "tracking",
    "单号": "tracking",
    "发货日期": "shipped_at",
    "抖音昵称": "nickname",
    "抖音ID": "nickname",
    "抖音号": "account",
    "备注": "item",
    "点赞量": "likes",
    "异常": "note",
}

PERIOD_META = {
    "2025年10月登记.pdf": ("2025年10月登记", "等级礼 / 会员礼"),
    "2025年11+12月等级会员周边登记.pdf": ("2025年11+12月登记", "等级礼 / 会员礼"),
    "2025年4+5月登记.pdf": ("2025年4+5月登记", "等级礼 / 会员礼"),
    "2025年6+7月.pdf": ("2025年6+7月登记", "等级礼 / 会员礼"),
    "2025年8月+9月登记 .pdf": ("2025年8+9月登记", "等级礼 / 会员礼"),
    "2025年众星成冕嘉年华打榜.pdf": ("2025年众星成冕嘉年华打榜", "活动打榜"),
    "2025年夏日森林奇遇记.pdf": ("2025年夏日森林奇遇记", "活动打榜"),
    "2025年小电人抽奖.pdf": ("2025年小电人抽奖", "抽奖"),
    "2025年生日+一竞到底发货表.pdf": ("2025年生日+一竞到底", "生日"),
    "2026年1月登记.pdf": ("2026年1月登记", "等级礼 / 会员礼"),
    "2026年2+3月登记.pdf": ("2026年2+3月登记", "等级礼 / 会员礼"),
    "2026年4+5月登记.pdf": ("2026年4+5月登记", "等级礼 / 会员礼"),
    "2026年50w粉保底周边.pdf": ("2026年50w粉保底周边", "保底周边"),
    "2026年6+7月登记.pdf": ("2026年6+7月登记", "等级礼 / 会员礼"),
    "2026年8+9月登记.pdf": ("2026年8+9月登记", "等级礼 / 会员礼"),
    "2026年二创发货（3-6）.pdf": ("2026年二创发货（3-6）", "二创"),
    "2026年二创发货（7-12）.pdf": ("2026年二创发货（7-12）", "二创"),
    "2026年幻乐岛之声打榜登记.pdf": ("2026年幻乐岛之声打榜", "活动打榜"),
    "2026年新春评论区抽奖.pdf": ("2026年新春评论区抽奖", "抽奖"),
    "2026年生日保底+生日二创+生日集卡.pdf": ("2026年生日保底+二创+集卡", "二创"),
    "2026年补发登记（2.4-7.4）.pdf": ("2026年补发登记（2.4-7.4）", "补发"),
    "2026年补发登记（截止2.6）.pdf": ("2026年补发登记（截止2.6）", "补发"),
    "2026年队决季之我们的歌.pdf": ("2026年队决季之我们的歌", "活动打榜"),
    "群星绽放季二创获奖发货.pdf": ("群星绽放季二创获奖", "二创"),
}


def is_yellow(fill) -> bool:
    if not fill or len(fill) < 3:
        return False
    r, g, b = fill[:3]
    return r >= 0.85 and g >= 0.75 and b <= 0.45


def is_red(fill) -> bool:
    if not fill or len(fill) < 3:
        return False
    r, g, b = fill[:3]
    return r >= 0.8 and g <= 0.45 and b <= 0.45


def highlight_ys(page) -> list[tuple[str, float, float]]:
    marks = []
    for drawing in page.get_drawings():
        fill = drawing.get("fill")
        rect = drawing.get("rect")
        if not rect:
            continue
        kind = "yellow" if is_yellow(fill) else ("red" if is_red(fill) else "")
        if not kind:
            continue
        # 说明区的大块黄底不是行标记；行内单元格大约 16–28px 高
        if rect.width >= 6 and 10 <= rect.height <= 36:
            marks.append((kind, rect.y0, rect.y1))
    return marks


def cluster_rows(words, y_tol=3.6):
    rows = []
    for word in sorted(words, key=lambda w: (w[1], w[0])):
        if rows and abs(word[1] - rows[-1]["y"]) <= y_tol:
            rows[-1]["items"].append(word)
            n = rows[-1]["n"] + 1
            rows[-1]["y"] = (rows[-1]["y"] * rows[-1]["n"] + word[1]) / n
            rows[-1]["n"] = n
        else:
            rows.append({"y": word[1], "n": 1, "items": [word]})
    for row in rows:
        row["items"].sort(key=lambda w: w[0])
        row["mid"] = sum((it[1] + it[3]) / 2 for it in row["items"]) / len(row["items"])
    return rows


def header_columns(items):
    cols = []
    for item in items:
        text = re.sub(r"\s+", "", item[4])
        cols.append({"text": text, "x0": item[0], "x1": item[2], "cx": (item[0] + item[2]) / 2})
    cols.sort(key=lambda c: c["cx"])
    # merge split header fragments that belong together
    merged = []
    for col in cols:
        if merged and col["x0"] - merged[-1]["x1"] < 8 and col["text"] not in HEADER_ALIASES:
            merged[-1]["text"] += col["text"]
            merged[-1]["x1"] = col["x1"]
            merged[-1]["cx"] = (merged[-1]["x0"] + merged[-1]["x1"]) / 2
        else:
            merged.append(col)
    usable = []
    for col in merged:
        if col["text"] in SKIP_HEADERS:
            col["skip"] = True
        usable.append(col)
    return usable


def looks_like_header(texts: list[str]) -> bool:
    joined = "".join(texts)
    has_no = "单号" in joined or "物流单号" in joined
    has_id = "抖音" in joined or "昵称" in joined
    return has_no and (has_id or "备注" in joined)


def assign_cells(row_items, columns):
    cells = {i: [] for i in range(len(columns))}
    if not columns:
        return cells
    bounds = []
    for i, col in enumerate(columns):
        left = (columns[i - 1]["cx"] + col["cx"]) / 2 if i else -1e9
        right = (col["cx"] + columns[i + 1]["cx"]) / 2 if i + 1 < len(columns) else 1e9
        bounds.append((left, right))
    for item in row_items:
        cx = (item[0] + item[2]) / 2
        idx = 0
        for i, (left, right) in enumerate(bounds):
            if left <= cx < right:
                idx = i
                break
        cells[idx].append(item[4])
    return {i: "".join(v).strip() for i, v in cells.items()}


def page_desc(page) -> str:
    lines = [ln.strip() for ln in page.get_text("text").splitlines() if ln.strip()]
    collected = []
    for line in lines:
        if line in {"快递发货物流管理登记表"} or line.startswith("徐来"):
            continue
        if line in HEADER_ALIASES or line in {"序号", "物流单号"}:
            break
        collected.append(line)
        if len(collected) >= 6:
            break
    return "".join(collected)


def normalize_tracking(value: str) -> str:
    text = re.sub(r"\s+", "", value or "")
    if not text or text in {"到付", "无", "-", "—"}:
        return ""
    return text if TRACK_RE.match(text) else ""


def parse_pdf(path: Path) -> dict:
    doc = pymupdf.open(path)
    columns = None
    desc = ""
    records = []
    marked = 0
    missing_account = 0
    for page in doc:
        if not desc:
            desc = page_desc(page)
        words = page.get_text("words")
        rows = cluster_rows(words)
        marks = highlight_ys(page)
        header_y = None
        for row in rows:
            texts = [it[4] for it in row["items"]]
            if looks_like_header(texts):
                columns = header_columns(row["items"])
                header_y = row["y"]
                break
        if not columns:
            continue
        for row in rows:
            if header_y is not None and row["y"] <= header_y + 2:
                continue
            cells = assign_cells(row["items"], columns)
            mapped = {}
            extra = []
            for i, col in enumerate(columns):
                value = cells.get(i, "")
                if col.get("skip"):
                    continue
                key = HEADER_ALIASES.get(col["text"])
                if key:
                    mapped[key] = value
                elif value:
                    extra.append(value)
            seq = mapped.get("seq", "")
            nickname = mapped.get("nickname", "")
            account = re.sub(r"\s+", "", mapped.get("account", ""))
            if "*" in account or MASKED_PHONE_RE.search(account):
                account = ""
            if "*" in nickname and not account:
                nickname = ""
            item = mapped.get("item", "")
            tracking = normalize_tracking(mapped.get("tracking", ""))
            shipped_at = mapped.get("shipped_at", "")
            note = mapped.get("note", "")
            likes = mapped.get("likes", "")
            if likes and not item:
                item = f"点赞量 {likes}"
            elif likes and item:
                item = f"{item} · 点赞 {likes}"
            if extra and not item:
                item = " ".join(extra)
            if seq and not re.fullmatch(r"\d+", seq) and not nickname and not account:
                continue
            if not nickname and not account and not item and not tracking:
                continue
            if not nickname and not account and not tracking:
                continue
            if not item:
                item = PERIOD_META.get(path.name, (path.stem, ""))[0]
            if seq and not re.fullmatch(r"\d+", seq):
                # 群星表没有“序号”表头，第一列是数字
                if not mapped.get("seq") and columns and columns[0]["text"] not in HEADER_ALIASES:
                    pass
            flag = ""
            for kind, y0, y1 in marks:
                if y0 - 2 <= row["mid"] <= y1 + 2:
                    flag = kind
                    break
            if flag:
                marked += 1
            if not account:
                missing_account += 1
            # 有单号视为已处理，不再挂待确认
            pending = bool(flag) and not tracking
            records.append(
                {
                    "account": account,
                    "nickname": nickname,
                    "item": item,
                    "tracking": tracking,
                    "shipped_at": shipped_at,
                    "pending": 1 if pending else 0,
                    "note": note or ("登记材料待确认，请联系管理员" if pending else ""),
                    "flag": flag,
                }
            )
    doc.close()
    return {
        "desc": desc,
        "records": records,
        "marked": marked,
        "missing_account": missing_account,
    }


SCHEMA = """
CREATE TABLE IF NOT EXISTS periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  source_file TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  period_id INTEGER NOT NULL,
  account TEXT NOT NULL DEFAULT '',
  nickname TEXT NOT NULL DEFAULT '',
  item TEXT NOT NULL DEFAULT '',
  tracking TEXT NOT NULL DEFAULT '',
  shipped_at TEXT NOT NULL DEFAULT '',
  pending INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  FOREIGN KEY(period_id) REFERENCES periods(id)
);
CREATE INDEX IF NOT EXISTS idx_records_account ON records(account);
CREATE INDEX IF NOT EXISTS idx_records_period ON records(period_id);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS registrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  nickname TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  item TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
"""


def ensure_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.executescript(SCHEMA)
    return conn


def default_settings():
    today = datetime.now().strftime("%Y-%m-%d")
    return {
        "siteName": "小薯条福利社",
        "siteSub": "礼物进度查询",
        "help": "栀锦 / 莉莉 / 薯条码头铺",
        "contacts": [
            {
                "name": "栀锦",
                "douyinId": "_54009278149",
                "url": "https://www.douyin.com/user/MS4wLjABAAAAicShwUNY0v41ZoHEmRUCdrsI04NODsk-UaVoKnI90Btvq8jN_a4B5ruTrTVlOCMJ",
            },
            {
                "name": "莉莉",
                "douyinId": "ShirleyX01010",
                "url": "https://www.douyin.com/user/MS4wLjABAAAAPJdsk4smF20yMmXceSGP1LHDIaWtctvouUawp9CA2hU",
            },
            {
                "name": "薯条码头铺",
                "douyinId": "mtstp",
                "url": "https://www.douyin.com/user/MS4wLjABAAAAf5jyal8cyH7KeOxrz9apvb8BOeLo1945WSmZqosKIzfkvYk5N8GzvGquqWmkqEqM",
            },
        ],
        "updatedAt": today,
        "queryHint": "请填写抖音号，不要填昵称。抖音号区分大小写。",
        "opens": [
            {
                "id": "level-2026-12",
                "kind": "等级礼",
                "label": "2026年12月",
                "from": "2026-12-15",
                "to": "2026-12-31",
                "enabled": True,
                "forced": False,
                "desc": "按当前等级填写 12 / 14 / 16 / 18 / 20 级",
                "qr": "/images/qr-form.svg",
                "formUrl": "",
            },
            {
                "id": "member-2026-12",
                "kind": "会员礼",
                "label": "2026年12+1月",
                "from": "2026-12-15",
                "to": "2026-12-31",
                "enabled": True,
                "forced": False,
                "desc": "A / B / C 档，本期有两项就分开填",
                "qr": "/images/qr-form.svg",
                "formUrl": "",
            },
        ],
    }


def upsert_period(conn, label, kind, desc, source, order):
    now = datetime.now().isoformat(timespec="seconds")
    conn.execute(
        """
        INSERT INTO periods(label, kind, description, source_file, sort_order, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(label) DO UPDATE SET
          kind=excluded.kind,
          description=excluded.description,
          source_file=excluded.source_file,
          sort_order=excluded.sort_order,
          updated_at=excluded.updated_at
        """,
        (label, kind, desc, source, order, now),
    )
    return conn.execute("SELECT id FROM periods WHERE label=?", (label,)).fetchone()[0]


def import_file(conn, path: Path, order: int) -> dict:
    parsed = parse_pdf(path)
    label, kind = PERIOD_META.get(path.name, (path.stem, ""))
    period_id = upsert_period(conn, label, kind, parsed["desc"], path.name, order)
    conn.execute("DELETE FROM records WHERE period_id=?", (period_id,))
    conn.executemany(
        """
        INSERT INTO records(period_id, account, nickname, item, tracking, shipped_at, pending, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        [
            (
                period_id,
                row["account"],
                row["nickname"],
                row["item"],
                row["tracking"],
                row["shipped_at"],
                row["pending"],
                row["note"],
            )
            for row in parsed["records"]
        ],
    )
    shipped = sum(1 for r in parsed["records"] if r["tracking"])
    pending = sum(1 for r in parsed["records"] if r["pending"])
    return {
        "file": path.name,
        "label": label,
        "records": len(parsed["records"]),
        "shipped": shipped,
        "pending": pending,
        "missing_account": parsed["missing_account"],
        "marked": parsed["marked"],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--src", required=True, help="PDF directory or a single PDF")
    parser.add_argument("--db", required=True, help="SQLite path")
    parser.add_argument("--json", help="optional summary json")
    args = parser.parse_args()

    src = Path(args.src)
    files = [src] if src.is_file() else sorted(src.glob("*.pdf"))
    if not files:
        print("没有找到 PDF", file=sys.stderr)
        sys.exit(1)

    conn = ensure_db(Path(args.db))
    summaries = []
    for i, file in enumerate(files):
        print(f"导入 {file.name} ...", flush=True)
        summaries.append(import_file(conn, file, i))
        conn.commit()

    settings = default_settings()
    settings["updatedAt"] = datetime.now().strftime("%Y-%m-%d")
    existing = conn.execute("SELECT COUNT(*) FROM settings").fetchone()[0]
    if existing == 0:
        for key, value in settings.items():
            conn.execute(
                "INSERT INTO settings(key, value) VALUES(?, ?)",
                (key, json.dumps(value, ensure_ascii=False) if not isinstance(value, str) else value),
            )
    else:
        conn.execute(
            "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            ("updatedAt", settings["updatedAt"]),
        )
        has_contacts = conn.execute("SELECT 1 FROM settings WHERE key = 'contacts'").fetchone()
        if not has_contacts:
            conn.execute(
                "INSERT INTO settings(key, value) VALUES(?, ?)",
                ("contacts", json.dumps(settings["contacts"], ensure_ascii=False)),
            )
    conn.execute(
        "INSERT INTO audit_logs(action, detail, created_at) VALUES (?, ?, ?)",
        ("import", json.dumps(summaries, ensure_ascii=False), datetime.now().isoformat(timespec="seconds")),
    )
    conn.commit()

    total = conn.execute("SELECT COUNT(*) FROM records").fetchone()[0]
    accounts = conn.execute("SELECT COUNT(DISTINCT account) FROM records WHERE account != ''").fetchone()[0]
    print(json.dumps({"files": len(files), "records": total, "accounts": accounts, "periods": summaries}, ensure_ascii=False, indent=2))
    if args.json:
        Path(args.json).write_text(json.dumps(summaries, ensure_ascii=False, indent=2), encoding="utf-8")
    conn.close()


if __name__ == "__main__":
    main()
