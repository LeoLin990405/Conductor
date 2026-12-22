#!/usr/bin/env python3
"""Incremental, idempotent non-project conversation archiver for memfw.

Reads redacted conversation turns exclusively through ``memfw.conversations.open_share``
(never raw transcripts), separates non-dev human topics from dev projects and subagent
noise, renders Markdown topic archives into ``~/Documents/Agent-Archive/`` (strictly
isolated from dev repositories and Orca's left-hand dev sidebar), and optionally writes
content-hashed topic digests back into ``memfw``.
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

BUCKETS: dict[str, dict[str, str]] = {
    "study": {
        "name": "学习与课程",
        "file": "study.md",
        "desc": "课程笔记、文献阅读、人类学/语料库语言学及学术方法论讨论",
    },
    "research": {
        "name": "研究与规划",
        "file": "research.md",
        "desc": "PhD/深造调研、黑客松复盘、生态调研与长线规划思考",
    },
    "personal": {
        "name": "个人事务与写作",
        "file": "personal.md",
        "desc": "简历与求职、邮件/文书起草、生活决策与日常事务",
    },
    "noise": {
        "name": "临时碎片与噪音",
        "file": "noise-log.md",
        "desc": "内部子代理、健康探针、空会话与零散语音碎片（折叠归档，不污染主索引）",
    },
}

DEFAULT_BRIDGE_URL = os.environ.get("STEPFUN_BRIDGE_URL", "http://127.0.0.1:8093/stepfun/v1")
DEFAULT_VAULT_ROOT = Path(os.environ.get("MEMFW_ROOT", str(Path.home() / ".local/share/memfw/fleet-vault")))
DEFAULT_ARCHIVE_DIR = Path(os.environ.get("AGENT_ARCHIVE_DIR", str(Path.home() / "Documents/Agent-Archive")))
DEFAULT_STATE_PATH = Path(os.environ.get("NONDEV_STATE_PATH", str(Path.home() / ".conductor/nondev-topics.json")))
DEFAULT_LOCK_PATH = Path(os.environ.get("NONDEV_LOCK_PATH", str(Path.home() / ".conductor/topic-archiver.lock")))
DEFAULT_PROJECT_HUB_PATH = Path.home() / ".conductor/project-hub.json"

USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.S)
META_TAG_RE = re.compile(r"<(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY|SYSTEM_MESSAGE)>.*?</(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY|SYSTEM_MESSAGE)>", re.S)
HEX_ID_RE = re.compile(r"^[0-9a-f]{8,}(?:-[0-9a-f]{4,}){0,4}$", re.I)

PROBE_PATTERNS = (
    "reply with exactly",
    "orca_step_ok",
    "step_ok",
    "ping pong",
    "hello test",
)

DEV_SIGNALS = (
    "github.com/",
    "git diff",
    "git worktree",
    "pull request",
    "pr #",
    "code review only",
    "pytest",
    "npm install",
    "brew upgrade",
    "pyproject.toml",
    "package.json",
    "cargo.toml",
    "orca-plugin.json",
    "tailscale",
    "homelab",
    "crossdesk",
    "memfw",
    "codexbar",
    "conductor",
    "blurt",
    "口喷",
    "orca",
    "opencli",
    "deepseek-harness",
    "model-farm",
    "docker",
    "systemd",
    "launchagent",
    "ssh ",
    "mcp server",
    "worktree",
    "typescript",
    "refactor",
    "修复",
    "报错",
    "重构",
    "部署",
    "插件",
    "代码",
    "仓库",
)

STUDY_SIGNALS = (
    "课程",
    "作业",
    "论文",
    "essay",
    "lecture",
    "reading",
    "syllabus",
    "教材",
    "文献",
    "笔记",
    "考试",
    "study",
    "学术写作",
)

RESEARCH_SIGNALS = (
    "博士",
    "phd",
    "ph.d",
    "申请",
    "留学",
    "大学",
    "高校",
    "黑客松",
    "hackathon",
    "调研",
    "研究一下",
    "趋势",
    "对比",
    "生态",
    "路线图",
    "职业规划",
    "方向",
    "论文选题",
    "研究计划",
    "proposal",
)

PERSONAL_SIGNALS = (
    "简历",
    "resume",
    "cv",
    "求职",
    "面试",
    "cover letter",
    "自我介绍",
    "签证",
    "机票",
    "酒店",
    "旅游",
    "旅行",
    "行程",
    "买什么",
    "推荐一款",
    "健康",
    "体检",
    "理财",
    "账单",
    "邮件",
    "写一封",
    "回复",
    "搬家",
    "租房",
    "礼物",
    "生活",
)


def acquire_lock(lock_path: Path):
    """Acquire non-blocking exclusive lock with stale-PID cleanup."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    if lock_path.exists():
        try:
            old_pid = int((lock_path.read_text(encoding="utf-8").strip() or "0").splitlines()[0])
            if old_pid > 0 and old_pid != os.getpid():
                os.kill(old_pid, 0)
                raise RuntimeError(f"另一个 topic-archiver 实例正在运行（PID {old_pid}）")
        except (ProcessLookupError, ValueError, IndexError):
            pass
        except PermissionError:
            pass

    fh = open(lock_path, "w", encoding="utf-8")
    try:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        fh.close()
        raise RuntimeError(f"锁文件 {lock_path} 被占用：{exc}") from exc
    fh.write(f"{os.getpid()}\n")
    fh.flush()
    return fh


def release_lock(fh, lock_path: Path) -> None:
    try:
        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass
    try:
        fh.close()
    except OSError:
        pass
    try:
        if lock_path.exists():
            lock_path.unlink()
    except OSError:
        pass


def clean_user_text(raw: str) -> str:
    """Extract clean human message text from Antigravity/CLI wrapped prompts."""
    text = str(raw or "").strip()
    if not text:
        return ""
    m = USER_REQ_RE.search(text)
    if m:
        text = m.group(1).strip()
    else:
        text = META_TAG_RE.sub("", text).strip()
    # Strip leading slash commands like /goal /swarm
    text = re.sub(r"^(?:/[a-z0-9_-]+\s+)+", "", text, flags=re.I).strip()
    # Collapse whitespace
    text = re.sub(r"\s+", " ", text).strip()
    return text


def load_dev_project_keywords() -> list[str]:
    kws: set[str] = set()
    if DEFAULT_PROJECT_HUB_PATH.exists():
        try:
            data = json.loads(DEFAULT_PROJECT_HUB_PATH.read_text(encoding="utf-8"))
            for p in data.get("projects", []):
                if p.get("id") in ("unassigned", "__archived__"):
                    continue
                for k in p.get("keywords") or []:
                    s = str(k).strip().lower()
                    if len(s) >= 3:
                        kws.add(s)
                name = str(p.get("name") or "").strip().lower()
                if len(name) >= 3:
                    kws.add(name)
        except Exception:
            pass
    return sorted(kws)


DEV_PATH_MARKERS = (
    "/documents/deepseek-harness/",
    "/github/",
    "/projects/",
    "/worktrees/",
    "/conductor-wt",
    "/.conductor/",
    "/.gemini/antigravity/scratch/",
    "/inbox-review",
    "/daemon-stream",
    "/memfw-core",
    "/mem-stack",
    "/web-refactor",
    "/zcode-",
    "/beyond-endpoint",
    "/review-merge-api",
    "/impact-map",
    "/cli-tui",
    "/memory-p0",
    "/cloud-isolated",
    "/dispatch-repo",
    "/sa-a2a",
)

DEV_PROJECT_EXACT = {
    "conductor-wt",
    "alphacn",
    "codexbar",
    "zcode-farm",
    "memfw",
    "memfw-core",
    "web-refactor",
    "dispatch-repo",
    "sa-a2a",
    "inbox-review",
    "daemon-stream",
    "mem-stack",
}
DEV_PROJECT_RE = re.compile(r"^(?:c\d+-dev|beyond-endpoint|zcode-|scratch-\d{4}-)", re.I)


def fast_preclassify(session: dict[str, Any]) -> dict[str, str] | None:
    """Zero-I/O fast path before calling memfw share.get()."""
    origin = str(session.get("origin") or "").strip().lower()
    app = str(session.get("app") or "unknown")
    turns = int(session.get("turns") or 0)
    project = str(session.get("project") or "").strip()
    cwd = str(session.get("cwd") or "").strip()

    if origin and origin != "interactive":
        return {"kind": "noise", "title": f"{app} · {origin}", "summary": f"非交互会话（{origin}）", "reason": f"origin={origin}"}
    if app == "typeless":
        return {"kind": "noise", "title": "typeless 语音碎片", "summary": "语音口述碎片", "reason": "app=typeless"}
    if turns <= 2:
        return {"kind": "noise", "title": f"{app} 短会话", "summary": f"极短会话（{turns}轮）", "reason": "turns<=2"}

    cwd_low = cwd.lower()
    proj_low = project.lower()
    if cwd_low and any(m in cwd_low for m in DEV_PATH_MARKERS):
        return {"kind": "dev", "title": project or cwd.rsplit("/", 1)[-1], "summary": "归属开发仓库/worktree 路径", "reason": "fast_dev_cwd"}
    if proj_low and (proj_low in DEV_PROJECT_EXACT or DEV_PROJECT_RE.match(proj_low)):
        return {"kind": "dev", "title": project, "summary": "归属已知开发项目", "reason": "fast_dev_project"}
    if cwd and not "[redacted" in cwd_low:
        p = Path(cwd)
        try:
            if p.is_dir() and any((p / marker).exists() for marker in (".git", "pyproject.toml", "package.json", "Cargo.toml", "go.mod")):
                return {"kind": "dev", "title": project or p.name, "summary": "本地 Git/代码仓库目录", "reason": "fast_dev_repo_dir"}
        except OSError:
            pass
    return None


def is_noise_or_probe(user_texts: list[str], turns_count: int, app: str) -> tuple[bool, str]:
    if app == "typeless":
        return True, "语音口述碎片"
    if not user_texts:
        return True, "无用户输入（子代理或系统消息）"
    first_low = user_texts[0].lower()
    if any(p in first_low for p in PROBE_PATTERNS):
        return True, "模型连通性探针"
    if first_low.startswith("import ") or first_low.startswith("from ") or first_low.startswith("#!/"):
        return True, "脚本代码片段探针"
    if turns_count <= 2 and len(user_texts[0]) < 12:
        return True, "极短一次性会话"
    return False, ""


def heuristic_classify(
    *,
    app: str,
    project: str,
    cwd: str,
    turns_count: int,
    user_texts: list[str],
    dev_keywords: list[str],
) -> dict[str, str]:
    """Deterministic classification into dev | study | research | personal | noise."""
    noisy, noise_reason = is_noise_or_probe(user_texts, turns_count, app)
    if noisy:
        return {"kind": "noise", "title": (user_texts[0][:32] if user_texts else f"{app} 内部会话"), "summary": noise_reason, "reason": noise_reason}

    combined_low = " ".join([project or "", cwd or "", *user_texts[:3]]).lower()
    title_seed = user_texts[0][:44].strip()

    # Check strong non-dev signals first when there's no repo cwd
    has_repo_cwd = bool(cwd and any(seg in cwd for seg in ("/Documents/deepseek-harness/", "/GitHub/", "/Projects/", "/worktrees/", "/.gemini/antigravity/scratch/")))

    study_hits = sum(1 for k in STUDY_SIGNALS if k in combined_low)
    research_hits = sum(1 for k in RESEARCH_SIGNALS if k in combined_low)
    personal_hits = sum(1 for k in PERSONAL_SIGNALS if k in combined_low)
    dev_hits = sum(1 for k in DEV_SIGNALS if k in combined_low) + sum(1 for k in dev_keywords if k in combined_low)

    if has_repo_cwd and study_hits == 0 and personal_hits == 0:
        return {"kind": "dev", "title": title_seed, "summary": "归属开发仓库路径", "reason": "工作目录为开发仓库"}

    if study_hits >= 1 and study_hits >= dev_hits:
        return {"kind": "study", "title": title_seed, "summary": title_seed, "reason": "命中课程/学术关键词"}
    if personal_hits >= 1 and personal_hits >= dev_hits:
        return {"kind": "personal", "title": title_seed, "summary": title_seed, "reason": "命中个人事务/简历关键词"}
    if research_hits >= 1 and dev_hits <= 1:
        return {"kind": "research", "title": title_seed, "summary": title_seed, "reason": "命中研究/规划关键词"}

    if dev_hits >= 1:
        return {"kind": "dev", "title": title_seed, "summary": "命中开发项目关键词", "reason": "开发项目会话"}

    # Fallback: ambiguous non-dev chat goes to research or personal based on length
    if turns_count >= 20:
        return {"kind": "research", "title": title_seed, "summary": title_seed, "reason": "长对话专题讨论"}
    return {"kind": "personal", "title": title_seed, "summary": title_seed, "reason": "通用非开发对话"}


def call_stepfun_classify(items: list[dict[str, Any]], bridge_url: str) -> dict[int, dict[str, str]]:
    """Use local 8093 StepFun bridge to refine titles, summaries, and buckets."""
    if not items:
        return {}
    sys_prompt = (
        "你是用户的个人对话知识整理助手。每条输入包含整数 idx、app、turns、firstUser、lastUser、project。\n"
        "请将每条归类为以下 5 类之一：\n"
        "- dev: 软件开发、写代码、调试、修bug、Git/PR、服务器/Homelab运维、AI插件/Agent工程开发\n"
        "- study: 课程学习、大学作业、人类学/语料库语言学、文献阅读、学术方法\n"
        "- research: PhD/留学申请、黑客松复盘、行业/工具/生态调研、长线规划思考\n"
        "- personal: 简历/求职、面试、邮件/文书起草、生活决策、财务/旅行/日常事务\n"
        "- noise: 内部子代理任务、空会话、连通性探针、无意义碎片\n"
        "同时为每条提炼一个干净简短的中文标题 title（<=24字，去掉客套与标签）和一句话进展摘要 summary（<=48字，不得编造）。\n"
        '仅返回 JSON：{"items":[{"idx":0,"kind":"research","title":"...","summary":"..."}]}'
    )
    payload = {
        "model": "step-3.5-flash",
        "temperature": 0.1,
        "messages": [
            {"role": "system", "content": sys_prompt},
            {
                "role": "user",
                "content": json.dumps(
                    [
                        {
                            "idx": i,
                            "app": it["app"],
                            "turns": it["turns"],
                            "project": it.get("project", ""),
                            "firstUser": it["first_user"][:220],
                            "lastUser": it.get("last_user", "")[:160],
                        }
                        for i, it in enumerate(items)
                    ],
                    ensure_ascii=False,
                ),
            },
        ],
    }

    url = f"{bridge_url.rstrip('/')}/chat/completions"
    body = json.dumps(payload).encode("utf-8")
    for attempt in range(2):
        try:
            req = urllib.request.Request(
                url,
                data=body,
                headers={"Content-Type": "application/json", "Authorization": "Bearer local-bridge"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=22) as resp:
                raw = json.loads(resp.read().decode("utf-8"))
            content = (raw.get("choices") or [{}])[0].get("message", {}).get("content", "")
            m = re.search(r"\{[\s\S]*\}", content)
            if not m:
                continue
            parsed = json.loads(m.group(0))
            out: dict[int, dict[str, str]] = {}
            for row in parsed.get("items") or []:
                idx = row.get("idx")
                kind = str(row.get("kind") or "").strip().lower()
                if isinstance(idx, int) and 0 <= idx < len(items) and kind in ("dev", "study", "research", "personal", "noise"):
                    out[idx] = {
                        "kind": kind,
                        "title": str(row.get("title") or "").strip()[:36],
                        "summary": str(row.get("summary") or "").strip()[:90],
                    }
            return out
        except (urllib.error.URLError, TimeoutError, ValueError, json.JSONDecodeError):
            if attempt == 0:
                time.sleep(1.5)
    return {}


def load_state(state_path: Path) -> dict[str, Any]:
    if state_path.exists():
        try:
            data = json.loads(state_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                data.setdefault("version", 1)
                data.setdefault("entries", {})
                data.setdefault("bucketHashes", {})
                return data
        except Exception:
            pass
    return {"version": 1, "lastRunAt": None, "entries": {}, "bucketHashes": {}}


def save_state(state_path: Path, state: dict[str, Any]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = state_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(state_path)


def render_archive_markdown(state: dict[str, Any], archive_dir: Path) -> dict[str, dict[str, Any]]:
    """Render ~/Documents/Agent-Archive/INDEX.md + per-bucket Markdown files."""
    archive_dir.mkdir(parents=True, exist_ok=True)
    entries = list((state.get("entries") or {}).values())
    now_iso = datetime.now().strftime("%Y-%m-%d %H:%M")

    grouped: dict[str, list[dict[str, Any]]] = {k: [] for k in BUCKETS}
    dev_skipped = 0
    for e in entries:
        kind = e.get("kind")
        if kind == "dev":
            dev_skipped += 1
        elif kind in grouped:
            grouped[kind].append(e)

    for k in grouped:
        grouped[k].sort(key=lambda x: str(x.get("updatedAt") or ""), reverse=True)

    bucket_meta: dict[str, dict[str, Any]] = {}
    for key, meta in BUCKETS.items():
        items = grouped[key]
        lines = [
            f"# {meta['name']}（非开发对话主题库）",
            "",
            f"> 更新时间：{now_iso} · 收录 **{len(items)}** 条对话 · 内容已通过 `memfw` 脱敏 · 与 Orca 开发工作区隔离",
            f"> 范围：{meta['desc']}",
            "",
        ]
        if key == "noise":
            lines.append("以下条目已自动折叠归档为临时碎片/内部子代理/探针，不写入主记忆检索：")
            lines.append("")
            lines.append("| 时间 | Agent | 轮数 | 归档原因 | Session ID |")
            lines.append("| --- | --- | ---: | --- | --- |")
            for it in items[:150]:
                dt = str(it.get("updatedAt") or "")[:10]
                lines.append(
                    f"| {dt} | `{it.get('app', '?')}` | {it.get('turns', 0)} | {str(it.get('summary') or it.get('reason') or '').replace('|', '/')} | `{it.get('sessionId', '')[:12]}` |"
                )
        else:
            if not items:
                lines.append("_当前暂无该主题的非开发对话。_")
            else:
                lines.append("## 对话目录与交接入口")
                lines.append("")
                for idx, it in enumerate(items, 1):
                    dt = str(it.get("updatedAt") or "")[:16].replace("T", " ")
                    sid = it.get("sessionId", "")
                    title = str(it.get("title") or sid[:12]).replace("\n", " ")
                    summary = str(it.get("summary") or "").replace("\n", " ")
                    lines.append(f"### {idx}. {title}")
                    lines.append(f"- **Agent**：`{it.get('app', '?')}` · **时间**：{dt} · **轮数**：{it.get('turns', 0)}")
                    if summary and summary != title:
                        lines.append(f"- **摘要**：{summary}")
                    lines.append(f"- **跨 Agent 交接**：`memfw conversations handoff {sid}`")
                    lines.append("")

        content = "\n".join(lines).rstrip() + "\n"
        out_path = archive_dir / meta["file"]
        out_path.write_text(content, encoding="utf-8")
        digest_hash = hashlib.sha256(
            json.dumps(
                [(x.get("sessionId"), x.get("updatedAt"), x.get("title"), x.get("summary")) for x in items],
                ensure_ascii=False,
            ).encode("utf-8")
        ).hexdigest()[:16]
        bucket_meta[key] = {
            "count": len(items),
            "file": str(out_path),
            "hash": digest_hash,
            "markdown": content,
        }

    # Master INDEX.md
    index_lines = [
        "# 非开发对话主题库总览（Agent-Archive）",
        "",
        f"> 最后增量整理：{now_iso} · 已扫描会话 **{len(entries)}** 条（其中开发项目会话 **{dev_skipped}** 条已自动隔离，保留在 Orca 项目归集）",
        "",
        "| 主题桶 | 收录条数 | 归档文档 | 说明 |",
        "| --- | ---: | --- | --- |",
    ]
    for key, meta in BUCKETS.items():
        index_lines.append(
            f"| **{meta['name']}** | {bucket_meta[key]['count']} | [{meta['file']}](./{meta['file']}) | {meta['desc']} |"
        )
    index_lines += [
        "",
        "## 如何跨 Agent 交接",
        "- 在 **Antigravity / Claude Code / Codex** 中：直接说「检索 memfw 的 `[非开发主题库]`」或调用 `conversation_handoff(session_id=...)`。",
        "- 在 **Orca 工具箱**中：打开右侧 `工具箱 → 记忆检索 → 非开发主题`，点击任意条目的「交接包」即可一键复制或派发。",
        "",
    ]
    (archive_dir / "INDEX.md").write_text("\n".join(index_lines), encoding="utf-8")
    return bucket_meta


def resolve_memfw_bin() -> str | None:
    candidates = [
        Path.home() / ".local/share/memfw/venv-082/bin/memfw",
        Path.home() / ".local/share/memfw/venv/bin/memfw",
        Path.home() / ".local/bin/memfw",
    ]
    for c in candidates:
        if c.exists() and os.access(c, os.X_OK):
            return str(c)
    return None


def sync_bucket_digests_to_memfw(
    bucket_meta: dict[str, dict[str, Any]],
    state: dict[str, Any],
    vault_root: Path,
) -> tuple[list[str], list[str]]:
    """Write changed non-noise bucket digests into memfw (with SQLITE_BUSY retry)."""
    written: list[str] = []
    failures: list[str] = []
    memfw_bin = resolve_memfw_bin()
    if not memfw_bin or not vault_root.exists():
        return written, ["memfw CLI 或 fleet-vault 不存在，无法写入长期记忆"]

    prev_hashes: dict[str, str] = state.setdefault("bucketHashes", {})
    for key in ("study", "research", "personal"):
        info = bucket_meta.get(key)
        if not info or info["count"] == 0:
            continue
        if prev_hashes.get(key) == info["hash"]:
            continue
        title = f"[非开发主题库] {BUCKETS[key]['name']}"
        # Keep memory body compact (<= 2400 chars) in canonical conductor-memfw-v1 format
        raw_md = info["markdown"][:2200].strip()
        body = (
            f"## 结论与事实\n{raw_md}\n\n"
            f"## 元数据\n"
            f"- format: conductor-memfw-v1\n"
            f"- type: reference\n"
            f"- scope: {BUCKETS[key]['name']}\n"
            f"- source: topic-archiver"
        )
        cmd = [
            memfw_bin,
            "add",
            "-r",
            str(vault_root),
            "--title",
            title,
            "--body",
            body,
            "--type",
            "reference",
            "--epistemic",
            "fact",
            "--apply",
        ]
        ok = False
        last_err = ""
        for attempt, backoff in enumerate((3, 8, 15), 1):
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
            out = (proc.stdout or "") + "\n" + (proc.stderr or "")
            if proc.returncode == 0 and '"status":"failed"' not in out:
                ok = True
                break
            last_err = out.strip()[-260:]
            if "SQLITE_BUSY" in out or "database is locked" in out:
                if attempt < 3:
                    time.sleep(backoff)
                    continue
            break
        if ok:
            prev_hashes[key] = info["hash"]
            written.append(key)
        else:
            failures.append(f"写入 memfw ({key}) 失败：{last_err or 'unknown error'}")
    return written, failures


def run_incremental(args: argparse.Namespace) -> dict[str, Any]:
    vault_root = Path(args.vault_root).expanduser()
    archive_dir = Path(args.archive_dir).expanduser()
    state_path = Path(args.state_path).expanduser()
    lock_path = Path(args.lock_path).expanduser()

    fh = acquire_lock(lock_path)
    try:
        state = load_state(state_path)
        entries: dict[str, dict[str, Any]] = state.setdefault("entries", {})

        # Manual move mode
        if args.move_session and args.move_bucket:
            sid = args.move_session.strip()
            bucket = args.move_bucket.strip()
            if bucket not in (*BUCKETS.keys(), "dev"):
                raise ValueError(f"不支持的分类：{bucket}")
            if sid not in entries:
                raise KeyError(f"未找到会话：{sid}")
            entries[sid]["kind"] = bucket
            entries[sid]["manual"] = True
            entries[sid]["updatedBucketAt"] = datetime.now(timezone.utc).isoformat()
            bucket_meta = render_archive_markdown(state, archive_dir)
            written: list[str] = []
            failures: list[str] = []
            if args.write_memfw:
                written, failures = sync_bucket_digests_to_memfw(bucket_meta, state, vault_root)
            state["lastRunAt"] = datetime.now(timezone.utc).isoformat()
            save_state(state_path, state)
            return {
                "ok": len(failures) == 0,
                "mode": "move",
                "sessionId": sid,
                "bucket": bucket,
                "memfwWritten": written,
                "failures": failures,
                "archiveDir": str(archive_dir),
            }

        from memfw.conversations import OPERATOR, open_share

        share = open_share(vault_root, OPERATOR)
        cutoff = None
        if args.days and args.days > 0:
            cutoff = (datetime.now(timezone.utc) - timedelta(days=args.days)).isoformat().replace("+00:00", "Z")

        candidates: list[dict[str, Any]] = []
        offset = 0
        scanned_total = 0
        max_limit = int(args.limit or 0)
        while max_limit <= 0 or len(candidates) < max_limit:
            res = share.list_sessions(limit=250, offset=offset)
            batch = res.get("sessions") or []
            if not batch:
                break
            stop_by_date = False
            for s in batch:
                scanned_total += 1
                upd = str(s.get("updated_at") or "")
                if cutoff and upd and upd < cutoff:
                    stop_by_date = True
                    break
                sid = str(s.get("session_id") or "")
                if not sid:
                    continue
                prev = entries.get(sid)
                if not args.full_rescan and prev:
                    # Skip manually classified or unchanged sessions
                    if prev.get("manual"):
                        continue
                    if prev.get("updatedAt") == upd and prev.get("turns") == s.get("turns"):
                        continue
                candidates.append(s)
                if max_limit > 0 and len(candidates) >= max_limit:
                    break
            if stop_by_date:
                break
            nxt = res.get("next_offset")
            if not nxt or nxt == offset:
                break
            offset = nxt

        dev_keywords = load_dev_project_keywords()
        ambiguous_for_llm: list[dict[str, Any]] = []
        newly_processed = 0
        fast_skipped = 0
        checkpoint_every = max(50, int(getattr(args, "checkpoint_every", 250) or 250))

        for s in candidates:
            sid = str(s["session_id"])
            app = str(s.get("app") or "unknown")
            turns_count = int(s.get("turns") or 0)
            project = str(s.get("project") or "")
            cwd = str(s.get("cwd") or "")
            updated_at = str(s.get("updated_at") or "")

            fast = fast_preclassify(s)
            if fast is not None:
                entries[sid] = {
                    "sessionId": sid,
                    "app": app,
                    "project": project,
                    "turns": turns_count,
                    "startedAt": str(s.get("started_at") or ""),
                    "updatedAt": updated_at,
                    "kind": fast["kind"],
                    "title": fast["title"] or f"{app} · {sid[:8]}",
                    "summary": fast["summary"],
                    "reason": fast["reason"],
                    "source": "fast",
                    "manual": False,
                }
                newly_processed += 1
                fast_skipped += 1
                if not args.dry_run and newly_processed % checkpoint_every == 0:
                    save_state(state_path, state)
                continue

            user_texts: list[str] = []
            try:
                head = share.get(sid, start=0, end=8)
                for t in head.get("turns") or []:
                    if t.get("role") == "user":
                        raw_t = str(t.get("text") or "").strip()
                        if raw_t.startswith("<SYSTEM_MESSAGE>"):
                            continue
                        cleaned = clean_user_text(raw_t)
                        if cleaned:
                            user_texts.append(cleaned)
                if turns_count > 12 and user_texts:
                    tail = share.get(sid, start=max(8, turns_count - 4), end=turns_count)
                    for t in reversed(tail.get("turns") or []):
                        if t.get("role") == "user":
                            raw_t = str(t.get("text") or "").strip()
                            if raw_t.startswith("<SYSTEM_MESSAGE>"):
                                continue
                            cleaned = clean_user_text(raw_t)
                            if cleaned and cleaned != user_texts[0]:
                                user_texts.append(cleaned)
                                break
            except Exception:
                pass

            h = heuristic_classify(
                app=app,
                project=project,
                cwd=cwd,
                turns_count=turns_count,
                user_texts=user_texts,
                dev_keywords=dev_keywords,
            )

            entry = {
                "sessionId": sid,
                "app": app,
                "project": project,
                "turns": turns_count,
                "startedAt": str(s.get("started_at") or ""),
                "updatedAt": updated_at,
                "kind": h["kind"],
                "title": h["title"] or f"{app} · {sid[:8]}",
                "summary": h["summary"],
                "reason": h["reason"],
                "source": "heuristic",
                "manual": False,
            }
            entries[sid] = entry
            newly_processed += 1

            # Send non-dev & non-noise human chats to local StepFun LLM for crisp title/summary/bucket
            if not args.no_llm and h["kind"] in ("study", "research", "personal") and user_texts:
                ambiguous_for_llm.append(
                    {
                        "sessionId": sid,
                        "app": app,
                        "turns": turns_count,
                        "project": project,
                        "first_user": user_texts[0],
                        "last_user": user_texts[-1] if len(user_texts) > 1 else "",
                    }
                )

            if not args.dry_run and newly_processed % checkpoint_every == 0:
                save_state(state_path, state)

        if not args.dry_run and newly_processed > 0:
            save_state(state_path, state)

        llm_refined = 0
        if not args.no_llm and ambiguous_for_llm:
            for i in range(0, len(ambiguous_for_llm), 15):
                chunk = ambiguous_for_llm[i : i + 15]
                refined = call_stepfun_classify(chunk, args.bridge_url)
                for idx, r in refined.items():
                    sid = chunk[idx]["sessionId"]
                    if sid in entries and not entries[sid].get("manual"):
                        entries[sid]["kind"] = r["kind"]
                        if r.get("title"):
                            entries[sid]["title"] = r["title"]
                        if r.get("summary"):
                            entries[sid]["summary"] = r["summary"]
                        entries[sid]["source"] = "llm"
                        llm_refined += 1
                if not args.dry_run and ((i // 15) + 1) % 3 == 0:
                    save_state(state_path, state)

        bucket_meta: dict[str, dict[str, Any]] = {}
        memfw_written: list[str] = []
        failures: list[str] = []

        if not args.dry_run:
            bucket_meta = render_archive_markdown(state, archive_dir)
            if args.write_memfw:
                memfw_written, failures = sync_bucket_digests_to_memfw(bucket_meta, state, vault_root)
            state["lastRunAt"] = datetime.now(timezone.utc).isoformat()
            state["archiveDir"] = str(archive_dir)
            save_state(state_path, state)

        counts = {k: 0 for k in (*BUCKETS.keys(), "dev")}
        for e in entries.values():
            k = e.get("kind")
            if k in counts:
                counts[k] += 1

        return {
            "ok": len(failures) == 0,
            "mode": "dry-run" if args.dry_run else "incremental",
            "scanned": scanned_total,
            "newlyProcessed": newly_processed,
            "fastSkipped": fast_skipped,
            "llmRefined": llm_refined,
            "counts": counts,
            "memfwWritten": memfw_written,
            "archiveDir": str(archive_dir),
            "statePath": str(state_path),
            "lastRunAt": state.get("lastRunAt"),
            "failures": failures,
        }
    finally:
        release_lock(fh, lock_path)


def main() -> int:
    parser = argparse.ArgumentParser(description="Incremental non-dev conversation topic archiver")
    parser.add_argument("--vault-root", default=str(DEFAULT_VAULT_ROOT))
    parser.add_argument("--archive-dir", default=str(DEFAULT_ARCHIVE_DIR))
    parser.add_argument("--state-path", default=str(DEFAULT_STATE_PATH))
    parser.add_argument("--lock-path", default=str(DEFAULT_LOCK_PATH))
    parser.add_argument("--bridge-url", default=DEFAULT_BRIDGE_URL)
    parser.add_argument("--days", type=int, default=30, help="Only scan sessions updated within N days (0=all)")
    parser.add_argument("--limit", type=int, default=120, help="Max new/updated sessions to process per run (0=all)")
    parser.add_argument("--checkpoint-every", type=int, default=250, help="Save incremental checkpoint every N sessions")
    parser.add_argument("--full-rescan", action="store_true")
    parser.add_argument("--no-llm", action="store_true")
    parser.add_argument("--write-memfw", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--move-session", default="")
    parser.add_argument("--move-bucket", default="")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    try:
        result = run_incremental(args)
    except Exception as exc:
        err = {"ok": False, "error": str(exc)}
        if args.json:
            print(json.dumps(err, ensure_ascii=False))
        else:
            print(f"❌ topic-archiver 失败：{exc}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    else:
        print(
            f"✅ 完成：扫描 {result.get('scanned', 0)} · 新增/更新 {result.get('newlyProcessed', 0)} · "
            f"LLM 精炼 {result.get('llmRefined', 0)} · 分布 {result.get('counts')}"
        )
        if result.get("failures"):
            for f in result["failures"]:
                print(f"⛔ {f}", file=sys.stderr)
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
