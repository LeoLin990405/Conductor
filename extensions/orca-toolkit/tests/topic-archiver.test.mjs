import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  TOPIC_ARCHIVER_SCRIPT,
  readTopicLibrary,
  runTopicArchiver
} from '../worker/topic-service.mjs'
import { resolveMemfwBinaries } from '../worker/memory-service.mjs'

test('topic-archiver.py: prompt cleaning, heuristic bucketing, stale lock recovery, and Markdown rendering', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-topic-archiver-'))
  try {
    const py = resolveMemfwBinaries().memfwPython
    assert.ok(py && fs.existsSync(py), 'memfw python must exist')

    const script = `
import importlib.util, pathlib, json
spec = importlib.util.spec_from_file_location("topic_archiver", ${JSON.stringify(TOPIC_ARCHIVER_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. clean_user_text strips Antigravity wrappers and slash prefixes
cleaned = mod.clean_user_text("<USER_REQUEST> /goal 你看看有什么在线的博士，美国+英国 </USER_REQUEST><ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>")
assert cleaned == "你看看有什么在线的博士，美国+英国", cleaned

# 2. heuristic_classify separates study / research / personal / dev / noise
assert mod.heuristic_classify(app="antigravity", project="", cwd="", turns_count=20, user_texts=["SOAS ANT7511 人类学本周文献笔记"], dev_keywords=[])["kind"] == "study"
assert mod.heuristic_classify(app="antigravity", project="outside-of-project", cwd="", turns_count=50, user_texts=["你看看有什么在线的博士，美国+英国"], dev_keywords=[])["kind"] == "research"
assert mod.heuristic_classify(app="antigravity", project="outside-of-project", cwd="", turns_count=12, user_texts=["你找一下我的简历帮我改一下"], dev_keywords=[])["kind"] == "personal"
assert mod.heuristic_classify(app="claude", project="DemoApp", cwd="/tmp/worktrees/pr1", turns_count=30, user_texts=["修复 git diff 报错并跑 pytest"], dev_keywords=["conductor"])["kind"] == "dev"
assert mod.heuristic_classify(app="opencode", project="", cwd="", turns_count=1, user_texts=["Reply with exactly one word: ORCA_STEP_OK"], dev_keywords=[])["kind"] == "noise"
assert mod.heuristic_classify(app="antigravity", project="", cwd="", turns_count=5, user_texts=[], dev_keywords=[])["kind"] == "noise"

# 2b. fast_preclassify skips subagents/<=2 turns/dev worktrees without I/O
assert mod.fast_preclassify({"origin": "subagent", "app": "claude", "turns": 50})["kind"] == "noise"
assert mod.fast_preclassify({"origin": "automated", "app": "codex", "turns": 20})["kind"] == "noise"
assert mod.fast_preclassify({"origin": "interactive", "app": "codex", "turns": 2})["kind"] == "noise"
assert mod.fast_preclassify({"origin": "interactive", "app": "codex", "turns": 40, "cwd": "/tmp/conductor-wt/inbox-review"})["kind"] == "dev"
assert mod.fast_preclassify({"origin": "interactive", "app": "antigravity", "turns": 40, "project": "outside-of-project"}) is None

# 3. stale PID lock recovery
lock_p = pathlib.Path(${JSON.stringify(tmpDir)}) / "stale.lock"
lock_p.write_text("9999999\\n", encoding="utf-8")
fh = mod.acquire_lock(lock_p)
mod.release_lock(fh, lock_p)
assert not lock_p.exists()

# 4. render_archive_markdown isolates dev and generates INDEX + bucket docs
arch = pathlib.Path(${JSON.stringify(tmpDir)}) / "archive"
state = {
  "version": 1,
  "entries": {
    "s1": {"sessionId": "s1", "app": "antigravity", "turns": 50, "updatedAt": "2026-12-14T06:00:00Z", "kind": "research", "title": "美英在线博士调研", "summary": "对比多所院校项目"},
    "s2": {"sessionId": "s2", "app": "claude", "turns": 20, "updatedAt": "2026-12-14T05:00:00Z", "kind": "dev", "title": "修复插件报错", "summary": "开发会话"},
    "s3": {"sessionId": "s3", "app": "antigravity", "turns": 2, "updatedAt": "2026-12-14T04:00:00Z", "kind": "noise", "title": "子代理", "summary": "无用户输入"}
  },
  "bucketHashes": {}
}
meta = mod.render_archive_markdown(state, arch)
assert meta["research"]["count"] == 1
assert meta["noise"]["count"] == 1
assert (arch / "INDEX.md").exists()
assert "美英在线博士调研" in (arch / "research.md").read_text(encoding="utf-8")
assert "修复插件报错" not in (arch / "research.md").read_text(encoding="utf-8")
print("PY_UNIT_OK")
`
    const out = execFileSync(py, ['-c', script], { encoding: 'utf8' })
    assert.ok(out.includes('PY_UNIT_OK'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('topic-service.mjs: readTopicLibrary and moveSession round-trip in isolated tmp dir', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-topic-svc-'))
  try {
    const statePath = path.join(tmpDir, 'nondev-topics.json')
    const archiveDir = path.join(tmpDir, 'Agent-Archive')
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        lastRunAt: '2026-12-14T06:00:00Z',
        archiveDir,
        entries: {
          'sess-phd': {
            sessionId: 'sess-phd',
            app: 'antigravity',
            turns: 120,
            updatedAt: '2026-12-14T05:00:00Z',
            kind: 'research',
            title: '英美在线博士调研',
            summary: '整理项目清单'
          },
          'sess-dev': {
            sessionId: 'sess-dev',
            app: 'codex',
            turns: 30,
            updatedAt: '2026-12-14T04:00:00Z',
            kind: 'dev',
            title: '修 PR',
            summary: '代码审查'
          }
        },
        bucketHashes: {}
      })
    )

    const lib1 = readTopicLibrary({ statePath, archiveDir })
    assert.equal(lib1.ok, true)
    assert.equal(lib1.nonDevCount, 1)
    assert.equal(lib1.devSkipped, 1)
    assert.equal(lib1.buckets.find((b) => b.id === 'research').count, 1)

    const moved = await runTopicArchiver({
      statePath,
      archiveDir,
      writeMemfw: false,
      moveSession: 'sess-phd',
      moveBucket: 'study'
    })
    assert.equal(moved.ok, true)
    assert.equal(moved.bucket, 'study')
    assert.ok(fs.existsSync(path.join(archiveDir, 'study.md')))
    assert.ok(fs.readFileSync(path.join(archiveDir, 'study.md'), 'utf8').includes('英美在线博士调研'))

    const lib2 = readTopicLibrary({ statePath, archiveDir })
    assert.equal(lib2.buckets.find((b) => b.id === 'study').count, 1)
    assert.equal(lib2.buckets.find((b) => b.id === 'research').count, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
