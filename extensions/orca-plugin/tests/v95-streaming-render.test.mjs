import test from 'node:test'
import assert from 'node:assert/strict'

import { healStreamingMarkdown } from '../editor/src/lib/stream-markdown.mjs'
import { extractPartialReplyStream, extractTopLevelJsonObjects, parseFreehandActions } from '../worker/orchestrator/freehand-runtime.mjs'
import { callSupervisorBrain } from '../worker/orchestrator/chat-routing-helpers.mjs'

test('v9.5 healStreamingMarkdown stabilizes partial inline bold/code/links and code fences without raw-token flash', () => {
  // Unclosed bold and inline code auto-close smoothly on active line
  assert.equal(healStreamingMarkdown('正在检查 **核心模块'), '正在检查 **核心模块**')
  assert.equal(healStreamingMarkdown('运行命令 `npm test'), '运行命令 `npm test`')
  assert.equal(healStreamingMarkdown('删除 ~~旧逻辑'), '删除 ~~旧逻辑~~')

  // Dangling empty openers are hidden until characters arrive
  assert.equal(healStreamingMarkdown('正在检查 **'), '正在检查 ')
  assert.equal(healStreamingMarkdown('运行 `'), '运行 ')

  // Partial markdown links never flash raw URLs
  assert.equal(
    healStreamingMarkdown('详情见 [构建日志](https://example.com/run/123'),
    '详情见 构建日志'
  )

  // Dangling opening fence backticks on final line are hidden
  assert.equal(healStreamingMarkdown('示例：\n``'), '示例：')
  assert.equal(healStreamingMarkdown('示例：\n`'), '示例：')

  // Partial closing fence inside an open code block is stripped without closing prematurely
  assert.equal(
    healStreamingMarkdown('```ts\nconst a = 1\n``'),
    '```ts\nconst a = 1'
  )
  // Real code lines inside an open code block stay untouched (no inline bold closing inside code)
  assert.equal(
    healStreamingMarkdown('```ts\nconst x = a ** b'),
    '```ts\nconst x = a ** b'
  )
})

test('v9.5 extractPartialReplyStream handles split unicode escapes, non-JSON fenced replies, and key-reordered JSON', () => {
  // Partial \uXXXX split across SSE chunks must NOT leak raw hex digits
  const partialUnicode = extractPartialReplyStream('{"action":"reply","content":"测试\\u4e')
  assert.equal(partialUnicode.phase, 'reply')
  assert.equal(partialUnicode.content, '测试')

  const completeUnicode = extractPartialReplyStream('{"action":"reply","content":"测试\\u4e2d"}')
  assert.equal(completeUnicode.phase, 'reply')
  assert.equal(completeUnicode.content, '测试中')

  // Normal Markdown reply starting with a code fence streams immediately as reply
  const codeReply = extractPartialReplyStream('```ts\nconsole.log(1)\n```')
  assert.equal(codeReply.phase, 'reply')
  assert.equal(codeReply.content, '```ts\nconsole.log(1)\n```')

  // Fenced JSON protocol reply still extracts prose without leaking envelope
  const fencedJson = extractPartialReplyStream('```json\n{"action":"reply","content":"已完成第 1 步')
  assert.equal(fencedJson.phase, 'reply')
  assert.equal(fencedJson.content, '已完成第 1 步')

  // Key-reordered JSON streams immediately
  const reordered = extractPartialReplyStream('{"content":"先输出正文","action":"reply"}')
  assert.equal(reordered.phase, 'reply')
  assert.equal(reordered.content, '先输出正文')

  // Planning bash & asking expose live labels/questions
  const bashPlan = extractPartialReplyStream('{"action":"bash","label":"审查流式渲染","command":"sa-worker')
  assert.equal(bashPlan.phase, 'planning_bash')
  assert.equal(bashPlan.content, '审查流式渲染')

  const askDraft = extractPartialReplyStream('{"action":"ask","question":"是否合并到 main')
  assert.equal(askDraft.phase, 'asking')
  assert.equal(askDraft.content, '是否合并到 main')
})

test('v9.5 callSupervisorBrain flushes final SSE tail even when all chunks arrive within throttle window', async () => {
  const sseChunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"先核对状态"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"{\\"action\\":\\"reply\\",\\"content\\":\\"第一段"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"，完整结尾。\\"}"}}]}\n\n',
    'data: [DONE]\n\n'
  ]
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    }
  })

  const deltas = []
  const out = await callSupervisorBrain({
    brainId: 'deepseek-flash',
    brains: [{ id: 'deepseek-flash', label: 'DeepSeek Flash', kind: 'deepseek-http', model: 'deepseek-chat' }],
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    cwd: process.cwd(),
    fetchImpl: async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' }
      }),
    onStreamDelta: (d) => deltas.push(d)
  })

  assert.equal(out, '{"action":"reply","content":"第一段，完整结尾。"}')
  assert.ok(deltas.length >= 2, `expected phase transition + final flush deltas, got ${deltas.length}`)
  const last = deltas.at(-1)
  assert.equal(last.phase, 'reply')
  assert.equal(last.content, '第一段，完整结尾。')
  assert.equal(last.force, true)
})

test('v9.5.1 extractTopLevelJsonObjects & parseFreehandActions preserve triple-backtick code fences inside reply content', () => {
  const md = '## 简报\n\n```ts\nconst x = 1;\n```\n\n```json\n{"ok":true}\n```'
  const fencedEnvelope = '```json\n' + JSON.stringify({ action: 'reply', content: md }) + '\n```'
  const objs = extractTopLevelJsonObjects(fencedEnvelope)
  assert.equal(objs.length, 1)
  assert.equal(objs[0].content, md)

  const actions = parseFreehandActions(fencedEnvelope)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].action, 'reply')
  assert.equal(actions[0].content, md)
  assert.match(actions[0].content, /```ts\nconst x = 1;\n```/)
  assert.match(actions[0].content, /```json\n\{"ok":true\}\n```/)
})
