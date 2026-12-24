/**
 * Virtual Company v2 — browser half.
 *
 * Three contributions:
 *   1. the 「虚拟公司」 entry in the left sidebar panel list and the main page
 *      it opens (workflow graph editor, source editor, run controls);
 *   2. the right-sidebar "任务" tab showing the live task list of the running
 *      workflow: current task enlarged, click a task for its details, done tasks
 *      carry a check mark;
 *   3. a floating badge on shell.overlay with the live agent count.
 *
 * Every piece of data comes from the Host routes under /virtualcompany-v2/api.
 * The workflow itself is parsed and executed by the Rust `vcflow` interpreter;
 * every node of the graph is executed by a real DSH subagent.
 */
window.__ModuleLoader__.load({
  id: 'dsh-virtualcompany-v2',
  factory(require) {
    const module = { exports: {} }
    const React = require('react')
    const { useState, useEffect, useRef, useCallback } = React

    const PANEL_ID = 'virtualcompany-v2'
    const TAB_ID = 'dsh-virtualcompany-v2'
    const TAB_KIND = 'virtualcompany-v2-tasks'
    const API = '/virtualcompany-v2/api'

    const STATUS_COLORS = {
      done: 'var(--dsw-alias-state-success, #3a9d5d)',
      running: 'var(--dsw-alias-state-business-primary, #4b7bec)',
      blocked: 'var(--dsw-alias-state-warning, #d08b1f)',
      failed: 'var(--dsw-alias-state-danger, #d9534f)',
      skipped: 'var(--dsw-alias-label-tertiary, #9a9a9a)',
      pending: 'var(--dsw-alias-label-tertiary, #aaa)',
    }
    const STATUS_ICON = { done: '✓', running: '●', failed: '✗', skipped: '⊘', blocked: '!' }

    async function api(path, init) {
      const options = init ?? {}
      const response = await fetch(`${API}${path}`, {
        cache: 'no-store',
        headers: options.body ? { 'content-type': 'application/json' } : undefined,
        ...options,
      })
      const payload = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
      if (payload.ok !== true) throw new Error(payload.error ?? `HTTP ${response.status}`)
      return payload
    }

    // ---------------------------------------------------------------- styles
    const PANEL_CSS = `
.vc2-quota-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin: 8px 0; }
.vc2-quota-num { font-size: 20px; font-weight: 600; }
.vc2-quota-bar { height: 8px; border-radius: 6px; background: rgba(255,255,255,.08); overflow: hidden; margin: 6px 0; }
.vc2-quota-bar > i { display: block; height: 100%; background: linear-gradient(90deg, #4b7bec, #7b5cff); }
.vc2-quota-bar.warn > i { background: linear-gradient(90deg, #e8a33d, #e0623d); }
.vc2-quota-entry { display: flex; gap: 8px; align-items: center; font-size: 12px; padding: 3px 0; border-bottom: 1px dashed rgba(255,255,255,.06); }
.vc2-provider-list { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
.vc2-btn.on { outline: 2px solid #4b7bec; }
.vc2-wrap { padding: 4px 2px 24px; color: var(--dsw-alias-label-primary, #e6e6e6); font-size: 13px; }
.vc2-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
.vc2-title { font-weight: 700; font-size: 15px; display: flex; align-items: center; gap: 8px; }
.vc2-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-state-business-primary, #4b7bec); box-shadow: 0 0 8px #4b7bec; }
.vc2-grow { flex: 1 1 auto; }
.vc2-btn { background: var(--dsw-alias-bg-secondary, #2a2a2e); color: inherit; border: 1px solid var(--dsw-alias-border-subtle, #3a3a40); border-radius: 8px; padding: 5px 11px; font-size: 12px; cursor: pointer; }
.vc2-btn:hover { border-color: var(--dsw-alias-state-business-primary, #4b7bec); }
.vc2-btn:disabled { opacity: .45; cursor: default; }
.vc2-btn.primary { background: #3f62d9; border-color: #3f62d9; color: #fff; }
.vc2-btn.danger { border-color: #8d3535; color: #f08c8c; }
.vc2-select, .vc2-input, .vc2-textarea { background: var(--dsw-alias-bg-secondary, #1d1d20); color: inherit; border: 1px solid var(--dsw-alias-border-subtle, #3a3a40); border-radius: 8px; padding: 5px 8px; font-size: 12px; }
.vc2-textarea { width: 100%; box-sizing: border-box; font-family: ui-monospace, Consolas, monospace; resize: vertical; }
.vc2-tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--dsw-alias-border-subtle, #2f2f35); margin-bottom: 12px; }
.vc2-tab { padding: 6px 12px; border: none; background: none; color: var(--dsw-alias-label-secondary, #999); cursor: pointer; font-size: 13px; border-bottom: 2px solid transparent; }
.vc2-tab.on { color: inherit; border-bottom-color: var(--dsw-alias-state-business-primary, #4b7bec); font-weight: 600; }
.vc2-card { border: 1px solid var(--dsw-alias-border-subtle, #2f2f35); border-radius: 10px; padding: 12px; margin-bottom: 12px; background: var(--dsw-alias-bg-secondary, rgba(255,255,255,.02)); }
.vc2-err { color: #f08c8c; background: rgba(217,83,79,.12); border: 1px solid rgba(217,83,79,.4); border-radius: 8px; padding: 8px 10px; margin-bottom: 10px; white-space: pre-wrap; font-size: 12px; }
.vc2-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 6px 0; }
.vc2-muted { color: var(--dsw-alias-label-tertiary, #8d8d93); font-size: 12px; }
.vc2-graph { position: relative; overflow: auto; border: 1px solid var(--dsw-alias-border-subtle, #2f2f35); border-radius: 10px; background: radial-gradient(circle at 1px 1px, rgba(255,255,255,.08) 1px, transparent 0) 0 0 / 18px 18px; }
.vc2-node { position: absolute; border-radius: 10px; border: 1px solid var(--dsw-alias-border-subtle, #3a3a40); background: var(--dsw-alias-bg-primary, #19191c); padding: 7px 9px; cursor: pointer; box-sizing: border-box; overflow: hidden; }
.vc2-node.sel { outline: 2px solid #4b7bec; }
.vc2-node-id { font-weight: 600; display: flex; gap: 6px; align-items: center; }
.vc2-node-title { font-size: 11px; color: var(--dsw-alias-label-tertiary, #9a9a9a); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 3px; }
.vc2-kv { display: grid; grid-template-columns: 84px 1fr; gap: 6px 8px; align-items: center; margin: 6px 0; font-size: 12px; }
.vc2-event { font-family: ui-monospace, Consolas, monospace; font-size: 11px; white-space: pre-wrap; word-break: break-word; padding: 2px 0; border-bottom: 1px dashed rgba(255,255,255,.06); }
/* right sidebar task tab */
.vc2-rt { padding: 8px 10px 16px; font-size: 12px; color: var(--dsw-alias-label-primary, #e6e6e6); height: 100%; box-sizing: border-box; overflow: auto; }
.vc2-rt-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.vc2-rt-now { border: 1px solid #3f62d9; background: #1a1f33; border-radius: 10px; padding: 9px 10px; margin-bottom: 10px; }
.vc2-rt-now .t { font-weight: 700; font-size: 13px; }
.vc2-rt-list { display: flex; flex-direction: column; gap: 4px; }
.vc2-rt-item { border-radius: 8px; padding: 6px 8px; border: 1px solid transparent; cursor: pointer; }
.vc2-rt-item:hover { border-color: var(--dsw-alias-border-subtle, #3a3a40); }
.vc2-rt-item.sel { border-color: #4b7bec; background: rgba(75,123,236,.08); }
.vc2-rt-item.done .t { color: var(--dsw-alias-label-tertiary, #9a9a9a); }
.vc2-rt-item .line { display: flex; align-items: center; gap: 7px; }
.vc2-rt-item .t { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.vc2-rt-detail { margin-top: 6px; border-top: 1px dashed rgba(255,255,255,.1); padding-top: 6px; font-size: 11px; white-space: pre-wrap; word-break: break-word; color: var(--dsw-alias-label-secondary, #b9b9c0); }

/* owner chat tab */
.vc2-owner { display: flex; flex-direction: column; gap: 10px; }
.vc2-msg { border: 1px solid var(--dsw-alias-border-subtle, #2f2f35); border-radius: 10px; padding: 9px 11px; background: rgba(255,255,255,.02); max-width: 92%; white-space: pre-wrap; word-break: break-word; font-size: 13px; line-height: 1.55; }
.vc2-msg.user { align-self: flex-end; background: rgba(63,98,217,.14); border-color: rgba(63,98,217,.45); }
.vc2-msg.assistant { align-self: flex-start; }
.vc2-msg .who { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8d8d93); margin-bottom: 4px; }
.vc2-owner-in { display: flex; gap: 8px; align-items: flex-end; }
.vc2-owner-in textarea { flex: 1 1 auto; }
.vc2-owner-log { display: flex; flex-direction: column; gap: 8px; max-height: 52vh; overflow: auto; padding: 2px 2px 8px; }

/* clarify choice board */
.vc2-clarify { display: flex; flex-direction: column; gap: 10px; margin-bottom: 12px; }
.vc2-clarify-card { border: 1px solid #3a4a7a; border-radius: 12px; padding: 12px 14px; background: linear-gradient(180deg, rgba(63,98,217,.10), rgba(63,98,217,.03)); }
.vc2-clarify-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 4px; }
.vc2-clarify-title { font-weight: 700; font-size: 14px; }
.vc2-clarify-ctx { color: var(--dsw-alias-label-secondary, #b9b9c0); font-size: 12px; margin: 4px 0 8px; white-space: pre-wrap; }
.vc2-clarify-q { margin: 10px 0 6px; }
.vc2-clarify-qtext { font-size: 13px; font-weight: 600; margin-bottom: 4px; }
.vc2-opt { display: flex; gap: 8px; align-items: flex-start; border: 1px solid var(--dsw-alias-border-subtle, #3a3a40); border-radius: 9px; padding: 7px 10px; margin: 4px 0; cursor: pointer; background: rgba(255,255,255,.02); }
.vc2-opt:hover { border-color: #4b7bec; }
.vc2-opt.picked { border-color: #3a9d5d; background: rgba(58,157,93,.12); }
.vc2-opt .lab { font-size: 13px; }
.vc2-opt .star { color: #e2b341; font-size: 11px; margin-left: 4px; }
.vc2-opt .det { color: var(--dsw-alias-label-tertiary, #8d8d93); font-size: 11px; margin-top: 2px; white-space: pre-wrap; }
.vc2-opt .exp { color: #9ec1ff; font-size: 11px; margin-top: 4px; white-space: pre-wrap; }
.vc2-opt-edit { display: flex; gap: 6px; align-items: center; margin: 4px 0; }
.vc2-opt-edit input { flex: 1 1 auto; }
.vc2-opt-custom { display: flex; gap: 6px; margin-top: 6px; }
.vc2-opt-custom input { flex: 1 1 auto; }
.vc2-menu { position: fixed; z-index: 3000; background: #232328; border: 1px solid #44444d; border-radius: 8px; padding: 4px; box-shadow: 0 8px 24px rgba(0,0,0,.5); }
.vc2-menu button { display: block; width: 100%; text-align: left; background: none; border: none; color: #e6e6e6; font-size: 12px; padding: 6px 10px; border-radius: 6px; cursor: pointer; }
.vc2-menu button:hover { background: rgba(255,255,255,.08); }

/* editable graph */
.vc2-graphedit { display: flex; flex-direction: column; gap: 8px; }
.vc2-graph-edit { height: 420px; overflow: hidden; cursor: grab; }
.vc2-graph-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.vc2-graph-edit .vc2-node { cursor: grab; }
.vc2-edit-drawer { border: 1px solid #4b6bc7; border-radius: 12px; padding: 12px; background: rgba(63,98,217,.08); display: flex; flex-direction: column; gap: 8px; }
.vc2-edit-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px; }
.vc2-node-pseudo { background: rgba(255,255,255,.03); border: 1px dashed rgba(255,255,255,.28); }
.vc2-node-pseudo.vc2-node { border-left-width: 1px; }
.vc2-field { display: flex; flex-direction: column; gap: 3px; font-size: 12px; }
.vc2-badge { position: fixed; right: 18px; bottom: 18px; z-index: 1500; border-radius: 999px; padding: 6px 11px; background: #26262b; border: 1px solid #3a3a40; color: #ddd; font-size: 11px; cursor: pointer; box-shadow: 0 4px 14px rgba(0,0,0,.35); }
`

    function StyleTag() {
      return React.createElement('style', { key: 'vc2-css' }, PANEL_CSS)
    }

    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: '' }
      }
      static getDerivedStateFromError(error) {
        return { error: String(error && error.stack ? error.stack : error) }
      }
      componentDidCatch(error) {
        console.error('[virtualcompany-v2] panel render failed', error)
      }
      render() {
        if (this.state.error !== '') {
          return React.createElement('pre', { className: 'vc2-err', style: { whiteSpace: 'pre-wrap', fontSize: 11 } }, this.state.error)
        }
        return this.props.children
      }
    }

    // --------------------------------------------------------------- data
    function deriveTasks(snapshot) {
      const graph = snapshot && snapshot.graph ? snapshot.graph : null
      const state = snapshot && snapshot.state ? snapshot.state : null
      const graphNodes = graph && Array.isArray(graph.nodes) ? graph.nodes : []
      const stateNodes = state && Array.isArray(state.nodes) ? state.nodes : []
      const byId = new Map(stateNodes.map((n) => [n.id, n]))
      const seen = new Set()
      const out = []
      const push = (id, attrs, prompt, s) => {
        const a = Object.assign({}, attrs || {}, (s && s.attrs) || {})
        out.push({
          id,
          attrs: a,
          prompt: prompt || a.prompt || '',
          status: (s && s.status) || 'pending',
          attempts: (s && s.attempts) || 0,
          startedAt: (s && s.startedAt) || null,
          finishedAt: (s && s.finishedAt) || null,
          output: (s && s.output) || '',
          error: (s && s.error) || '',
        })
      }
      for (const g of graphNodes) {
        seen.add(g.id)
        push(g.id, g.attrs, g.prompt, byId.get(g.id))
      }
      for (const s of stateNodes) if (!seen.has(s.id)) push(s.id, null, '', s)
      return out
    }

    function taskTitle(task) {
      const a = task.attrs || {}
      if (typeof a.title === 'string' && a.title.length > 0) return a.title
      const line = String(task.prompt || '').split('\n').find((l) => l.trim().length > 0)
      if (line) return line.trim().slice(0, 48)
      return task.id
    }

    function useSnapshot(intervalMs) {
      const [snapshot, setSnapshot] = useState(null)
      const [error, setError] = useState('')
      const [tick, setTick] = useState(0)
      useEffect(() => {
        let alive = true
        let timer = null
        const run = async () => {
          try {
            const res = await api('/panel')
            if (!alive) return
            setSnapshot(res.snapshot ?? null)
            setError('')
          } catch (err) {
            if (alive) setError(err instanceof Error ? err.message : String(err))
          }
        }
        run()
        timer = setInterval(run, intervalMs)
        return () => {
          alive = false
          if (timer) clearInterval(timer)
        }
      }, [intervalMs, tick])
      const refresh = useCallback(() => setTick((t) => t + 1), [])
      return { snapshot, error, refresh }
    }

    // ------------------------------------------------------- graph layout
    function layoutGraph(graph) {
      const nodes = graph && Array.isArray(graph.nodes) ? graph.nodes : []
      const edges = graph && Array.isArray(graph.edges) ? graph.edges : []
      const rank = new Map(nodes.map((n) => [n.id, 0]))
      for (let i = 0; i < nodes.length; i++) {
        for (const e of edges) {
          const a = rank.get(e.from)
          const b = rank.get(e.to)
          if (a !== undefined && b !== undefined && b < a + 1) rank.set(e.to, a + 1)
        }
      }
      const columns = new Map()
      for (const n of nodes) {
        const r = rank.get(n.id) ?? 0
        if (!columns.has(r)) columns.set(r, [])
        columns.get(r).push(n)
      }
      const W = 176
      const H = 58
      const GX = 54
      const GY = 18
      const ranks = [...columns.keys()].sort((a, b) => a - b)
      let maxRows = 1
      for (const r of ranks) maxRows = Math.max(maxRows, columns.get(r).length)
      const pos = new Map()
      ranks.forEach((r, ci) => {
        const list = columns.get(r)
        const offset = ((maxRows - list.length) * (H + GY)) / 2
        list.forEach((n, ri) => {
          pos.set(n.id, { x: 22 + ci * (W + GX), y: 18 + offset + ri * (H + GY), w: W, h: H })
        })
      })
      return {
        pos,
        width: Math.max(320, ranks.length * (W + GX) + 20),
        height: Math.max(140, maxRows * (H + GY) + 36),
        edges,
        nodes,
      }
    }

    function NodeGraph({ graph, tasks, selected, onSelect }) {
      const layout = layoutGraph(graph)
      const byId = new Map(tasks.map((t) => [t.id, t]))
      const lines = []
      for (let i = 0; i < layout.edges.length; i++) {
        const e = layout.edges[i]
        const a = layout.pos.get(e.from)
        const b = layout.pos.get(e.to)
        if (!a || !b) continue
        const x1 = a.x + a.w
        const y1 = a.y + a.h / 2
        const x2 = b.x
        const y2 = b.y + b.h / 2
        const mx = (x1 + x2) / 2
        lines.push(React.createElement('path', {
          key: `e${i}`,
          d: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`,
          stroke: e.when || e.otherwise ? 'rgba(255,255,255,.28)' : 'rgba(255,255,255,.5)',
          strokeWidth: 1.4,
          fill: 'none',
        }))
      }
      const nodeEls = layout.nodes.map((n) => {
        const p = layout.pos.get(n.id)
        const t = byId.get(n.id)
        const status = t ? t.status : 'pending'
        const color = STATUS_COLORS[status] ?? STATUS_COLORS.pending
        return React.createElement('div', {
          key: n.id,
          className: `vc2-node${selected === n.id ? ' sel' : ''}`,
          style: { left: p.x, top: p.y, width: p.w, height: p.h, borderLeft: `3px solid ${color}` },
          onClick: () => onSelect(n.id),
          title: t ? t.prompt : n.prompt,
        }, [
          React.createElement('div', { key: 'id', className: 'vc2-node-id' }, [
            React.createElement('span', { key: 'i', style: { color } }, STATUS_ICON[status] || '○'),
            React.createElement('span', { key: 't' }, n.id),
            t && t.attempts > 1 ? React.createElement('span', { key: 'a', className: 'vc2-muted' }, `×${t.attempts}`) : null,
          ]),
          React.createElement('div', { key: 'title', className: 'vc2-node-title' }, taskTitle(t ?? { id: n.id, attrs: n.attrs, prompt: n.prompt })),
        ])
      })
      return React.createElement('div', { className: 'vc2-graph', style: { width: '100%', height: Math.min(520, layout.height + 6) } }, [
        React.createElement('svg', { key: 'svg', width: layout.width, height: layout.height, style: { position: 'absolute', left: 0, top: 0 } }, lines),
        ...nodeEls,
      ])
    }

    // ------------------------------------------------------------- pieces
    function RunControls({ snapshot, workflowName, onChanged, error, setError, cwd, setCwd, graphInputs, inputValues, setInputValue }) {
      const running = Boolean(snapshot && (snapshot.running || (snapshot.state && !snapshot.state.run.finished && snapshot.runId)))
      const state = snapshot && snapshot.state ? snapshot.state : null
      const paused = Boolean(state && state.run && state.run.paused)
      const [busy, setBusy] = useState('')

      const call = async (path, body, label) => {
        setBusy(label)
        setError('')
        try {
          await api(path, { method: 'POST', body: JSON.stringify(body) })
          onChanged()
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy('')
        }
      }

      return React.createElement('div', { className: 'vc2-card' }, [
        React.createElement('div', { key: 'row', className: 'vc2-row' }, [
          React.createElement('span', { key: 'l', className: 'vc2-muted' }, '工作目录'),
          React.createElement('input', {
            key: 'cwd', className: 'vc2-input', style: { flex: '1 1 260px' }, value: cwd, placeholder: '可选，默认当前目录',
            onChange: (e) => setCwd(e.target.value),
          }),
        ]),
        graphInputs.length > 0 && React.createElement('div', { key: 'inputs' }, [
          React.createElement('div', { key: 'h', className: 'vc2-muted', style: { marginTop: 4 } }, '流程输入（input）'),
          ...graphInputs.map((inp) => React.createElement('div', { key: inp.name, className: 'vc2-row' }, [
            React.createElement('span', { key: 'n', style: { minWidth: 90 } }, inp.name),
            React.createElement('input', {
              key: 'v', className: 'vc2-input', style: { flex: '1 1 200px' },
              value: inputValues[inp.name] ?? inp.default ?? '',
              onChange: (e) => setInputValue(inp.name, e.target.value),
            }),
          ])),
        ]),
        React.createElement('div', { key: 'btns', className: 'vc2-row' }, [
          React.createElement('button', {
            key: 'run', className: 'vc2-btn primary', disabled: !workflowName || Boolean(busy),
            onClick: () => call('/run', {
              name: workflowName,
              cwd: cwd.trim().length > 0 ? cwd.trim() : undefined,
              inputs: inputValues,
            }, 'run'),
          }, busy === 'run' ? '启动中…' : (running ? '重新运行' : '▶ 运行流程')),
          running && React.createElement('button', {
            key: 'pause', className: 'vc2-btn', disabled: Boolean(busy),
            onClick: () => call('/control', { op: paused ? 'resume' : 'pause' }, 'pause'),
          }, paused ? '继续' : '暂停'),
          running && React.createElement('button', {
            key: 'kill', className: 'vc2-btn danger', disabled: Boolean(busy),
            onClick: () => call('/control', { op: 'kill' }, 'kill'),
          }, '终止流程'),
          React.createElement('span', { key: 's', className: 'vc2-muted' }, running ? (paused ? '已暂停' : '运行中') : (state && state.run.finished ? '已结束' : '空闲')),
        ]),
      ])
    }


    // ------------------------------------------------------- graph editor
    function initialPositions(graph) {
      const out = {}
      const nodes = graph && Array.isArray(graph.nodes) ? graph.nodes : []
      const layout = layoutGraph(graph)
      let maxX = 0
      for (const n of nodes) {
        const p = layout.pos.get(n.id)
        if (p) {
          out[n.id] = { x: p.x + 150, y: p.y + 20 }
          maxX = Math.max(maxX, p.x + 150 + 176)
        }
      }
      out.start = { x: 16, y: 26 }
      out.end = { x: maxX + 70, y: 26 }
      return out
    }

    function literalText(v) {
      if (typeof v === 'number' && Number.isFinite(v)) return String(v)
      if (typeof v === 'boolean') return v ? 'true' : 'false'
      let out = ''
      for (const ch of String(v)) {
        if (ch === '\\') out += '\\\\'
        else if (ch === '"') out += '\\"'
        else if (ch === '\n') out += '\\n'
        else if (ch === '\t') out += '\\t'
        else if (ch === '\r') out += '\\r'
        else out += ch
      }
      return `"${out}"`
    }

    function serializeGraph(graph) {
      const lines = [`workflow ${literalText(graph.name || 'workflow')} {`]
      for (const inp of graph.inputs || []) {
        lines.push(`  input ${inp.name} = ${literalText(inp.default ?? '')}`)
      }
      for (const n of graph.nodes || []) {
        lines.push(`  node ${n.id} {`)
        const attrs = n.attrs || {}
        const prompt = n.prompt !== undefined ? n.prompt : (attrs.prompt ?? '')
        for (const k of Object.keys(attrs)) {
          if (k === 'prompt') continue
          lines.push(`    ${k} ${literalText(attrs[k])}`)
        }
        if (prompt !== '') lines.push(`    prompt ${literalText(prompt)}`)
        lines.push('  }')
      }
      for (const e of graph.edges || []) {
        let line = `  edge ${e.from} -> ${e.to}`
        if (e.when !== null && e.when !== undefined && String(e.when).trim().length > 0) line += ` when ${e.when}`
        else if (e.otherwise) line += ' otherwise'
        lines.push(line)
      }
      lines.push('}')
      return lines.join('\n') + '\n'
    }

    function GraphEditor({ graph, tasks, selected, onSelect, workflowName, onSaved, setError }) {
      const [g, setG] = useState(graph)
      const [pos, setPos] = useState(() => initialPositions(graph))
      const [zoom, setZoom] = useState(1)
      const [pan, setPan] = useState({ x: 0, y: 0 })
      const [dirty, setDirty] = useState(false)
      const [saving, setSaving] = useState(false)
      const [edit, setEdit] = useState(null)
      const [drag, setDrag] = useState(null)
      const [panDrag, setPanDrag] = useState(null)
      const [showAdd, setShowAdd] = useState(false)
      const [addForm, setAddForm] = useState({ id: '', prompt: '' })
      const [showLink, setShowLink] = useState(false)
      const [linkForm, setLinkForm] = useState({ from: '', to: '', when: '', otherwise: false })
      const [localErr, setLocalErr] = useState('')
      const boxRef = useRef(null)

      useEffect(() => {
        setG(graph)
        setPos(initialPositions(graph))
        setDirty(false)
      }, [graph])

      useEffect(() => {
        if (!drag) return
        const move = (e) => {
          const dx = (e.clientX - drag.sx) / zoom
          const dy = (e.clientY - drag.sy) / zoom
          setPos((prev) => Object.assign({}, prev, { [drag.id]: { x: Math.max(0, drag.ox + dx), y: Math.max(0, drag.oy + dy) } }))
        }
        const up = () => setDrag(null)
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
      }, [drag, zoom])

      useEffect(() => {
        if (!panDrag) return
        const move = (e) => setPan({ x: panDrag.px + (e.clientX - panDrag.sx), y: panDrag.py + (e.clientY - panDrag.sy) })
        const up = () => setPanDrag(null)
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
      }, [panDrag])

      if (!g || !Array.isArray(g.nodes)) return null

      const W = 176
      const H = 58
      const tasksById = new Map((tasks || []).map((t) => [t.id, t]))
      const nodeById = new Map(g.nodes.map((n) => [n.id, n]))
      const fail = (msg) => { setLocalErr(msg); if (setError) setError(msg) }

      const onWheel = (e) => {
        e.preventDefault()
        const rect = boxRef.current ? boxRef.current.getBoundingClientRect() : { left: 0, top: 0 }
        const next = Math.min(2.4, Math.max(0.35, zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12)))
        const mx = e.clientX - rect.left
        const my = e.clientY - rect.top
        const wx = (mx - pan.x) / zoom
        const wy = (my - pan.y) / zoom
        setZoom(next)
        setPan({ x: mx - wx * next, y: my - wy * next })
      }

      const fitView = () => {
        const layout = layoutGraph(g)
        const rect = boxRef.current ? boxRef.current.getBoundingClientRect() : null
        const cw = rect ? rect.width : 800
        const ch = rect ? rect.height : 420
        const z = Math.min(1.2, Math.max(0.4, Math.min(cw / Math.max(1, layout.width + 150 + 90), ch / Math.max(1, layout.height + 70))))
        setZoom(z)
        setPan({ x: 6, y: 6 })
      }

      const openEdit = (node) => {
        const attrs = node.attrs || {}
        setEdit({
          id: node.id,
          prompt: node.prompt !== undefined ? node.prompt : (attrs.prompt ?? ''),
          provider: attrs.provider ?? '',
          model: attrs.model ?? '',
          preset: attrs.preset ?? '',
          reasoning: attrs.reasoning ?? '',
          join: attrs.join ?? 'all',
          retry: String(attrs.retry ?? 0),
          temperature: attrs.temperature !== undefined ? String(attrs.temperature) : '',
          timeout: attrs.timeout ?? '',
          kind: attrs.kind ?? 'agent',
          workflow: attrs.workflow ?? '',
        })
        if (onSelect) onSelect(node.id)
      }

      const applyEdit = () => {
        if (!edit) return
        const node = nodeById.get(edit.id)
        if (!node) { setEdit(null); return }
        const attrs = Object.assign({}, node.attrs || {})
        for (const k of ['provider', 'model', 'preset', 'reasoning', 'join', 'retry', 'temperature', 'timeout', 'kind', 'workflow', 'prompt']) delete attrs[k]
        const put = (k, v) => { if (v !== undefined && v !== null && String(v).trim().length > 0) attrs[k] = v }
        put('provider', edit.provider.trim())
        put('model', edit.model.trim())
        put('preset', edit.preset.trim())
        put('reasoning', edit.reasoning.trim())
        const temp = Number(edit.temperature)
        if (edit.temperature.trim() !== '' && Number.isFinite(temp)) put('temperature', temp)
        put('timeout', edit.timeout.trim())
        if (edit.kind === 'workflow') { attrs.kind = 'workflow'; put('workflow', edit.workflow.trim()) }
        if (edit.join === 'any') attrs.join = 'any'
        const retry = Number(edit.retry)
        if (Number.isFinite(retry) && retry > 0) attrs.retry = Math.floor(retry)
        const nextNodes = g.nodes.map((n) => (n.id === edit.id ? Object.assign({}, n, { prompt: edit.prompt, attrs }) : n))
        setG(Object.assign({}, g, { nodes: nextNodes }))
        setDirty(true)
        setEdit(null)
      }

      const addNode = () => {
        const id = addForm.id.trim()
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) { fail('节点名只能用字母/数字/下划线，且不能以数字开头'); return }
        if (nodeById.has(id)) { fail(`节点 ${id} 已存在`); return }
        const node = { id, attrs: { prompt: addForm.prompt }, prompt: addForm.prompt }
        const layout = layoutGraph(g)
        const maxY = Math.max(18, layout.height || 18)
        setG(Object.assign({}, g, { nodes: g.nodes.concat([node]) }))
        setPos((prev) => Object.assign({}, prev, { [id]: { x: 22, y: maxY } }))
        setDirty(true)
        setLocalErr('')
        setAddForm({ id: '', prompt: '' })
        setShowAdd(false)
      }

      const addLink = () => {
        const from = linkForm.from.trim()
        const to = linkForm.to.trim()
        const fromOk = from === 'start' || nodeById.has(from)
        const toOk = to === 'end' || nodeById.has(to)
        if (!fromOk || !toOk) { fail('连线两端的节点不存在（start / end 也可作为端点）'); return }
        if (from === to) { fail('不能连到自己'); return }
        const when = linkForm.when.trim()
        const edge = { from, to, when: when.length > 0 ? when : null, otherwise: when.length === 0 ? Boolean(linkForm.otherwise) : false }
        setG(Object.assign({}, g, { edges: g.edges.concat([edge]) }))
        setDirty(true)
        setLocalErr('')
        setLinkForm({ from: '', to: '', when: '', otherwise: false })
        setShowLink(false)
      }

      const removeNode = (id) => {
        setG(Object.assign({}, g, {
          nodes: g.nodes.filter((n) => n.id !== id),
          edges: g.edges.filter((e) => e.from !== id && e.to !== id),
        }))
        setDirty(true)
        setEdit(null)
      }

      const save = async () => {
        setSaving(true)
        setLocalErr('')
        if (setError) setError('')
        try {
          const source = serializeGraph(g)
          const name = workflowName || (String(g.name || 'workflow').endsWith('.vcwf') ? g.name : `${g.name}.vcwf`)
          const res = await api('/workflow', { method: 'POST', body: JSON.stringify({ name, source }) })
          if (!res.ok) { fail(res.error || '保存失败'); return }
          setDirty(false)
          if (onSaved) onSaved(res, source)
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err))
        } finally {
          setSaving(false)
        }
      }

      const discard = () => {
        setG(graph)
        setPos(initialPositions(graph))
        setDirty(false)
        setEdit(null)
      }

      let extentW = 320
      let extentH = 160
      const displayNodes = [{ id: 'start', attrs: {}, prompt: '', pseudo: true }]
        .concat(g.nodes.map((n) => Object.assign({}, n, { pseudo: false })))
        .concat([{ id: 'end', attrs: {}, prompt: '', pseudo: true }])
      for (const n of displayNodes) {
        const p = pos[n.id] || { x: 22, y: 18 }
        extentW = Math.max(extentW, p.x + W + 48)
        extentH = Math.max(extentH, p.y + H + 48)
      }

      const lines = []
      const edgesList = g.edges || []
      for (let i = 0; i < edgesList.length; i++) {
        const e = edgesList[i]
        const a = pos[e.from]
        const b = pos[e.to]
        if (!a || !b) continue
        const x1 = a.x + W
        const y1 = a.y + H / 2
        const x2 = b.x
        const y2 = b.y + H / 2
        const mx = (x1 + x2) / 2
        lines.push(React.createElement('path', {
          key: `e${i}`,
          d: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`,
          stroke: e.when || e.otherwise ? 'rgba(255,255,255,.28)' : 'rgba(255,255,255,.5)',
          strokeWidth: 1.4,
          fill: 'none',
        }))
      }

      const nodeEls = displayNodes.map((n) => {
        const p = pos[n.id] || { x: 22, y: 18 }
        const t = tasksById.get(n.id)
        const status = t ? t.status : 'pending'
        const color = n.pseudo ? 'rgba(255,255,255,.35)' : (STATUS_COLORS[status] ?? STATUS_COLORS.pending)
        return React.createElement('div', {
          key: n.id,
          className: `vc2-node${selected === n.id ? ' sel' : ''}${n.pseudo ? ' vc2-node-pseudo' : ''}`,
          style: { left: p.x, top: p.y, width: W, height: H, borderLeft: `3px solid ${color}`, cursor: 'grab' },
          title: n.pseudo ? 'start / end 是固定入口出口，可拖动；用「＋ 连线」把 start 或 end 连到节点' : '拖动移动；右键编辑节点',
          onClick: () => { if (!n.pseudo && onSelect) onSelect(n.id) },
          onDoubleClick: () => { if (!n.pseudo) openEdit(n) },
          onContextMenu: (e) => { e.preventDefault(); e.stopPropagation(); if (!n.pseudo) openEdit(n) },
          onPointerDown: (e) => {
            if (e.button !== 0) return
            e.stopPropagation()
            setDrag({ id: n.id, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y })
            if (!n.pseudo && onSelect) onSelect(n.id)
          },
        }, [
          React.createElement('div', { key: 'id', className: 'vc2-node-id' }, [
            React.createElement('span', { key: 'i', style: { color } }, n.pseudo ? (n.id === 'start' ? '▶' : '■') : (STATUS_ICON[status] || '○')),
            React.createElement('span', { key: 't' }, n.pseudo ? n.id : n.id),
            t && t.attempts > 1 ? React.createElement('span', { key: 'a', className: 'vc2-muted' }, `×${t.attempts}`) : null,
          ]),
          React.createElement('div', { key: 'title', className: 'vc2-node-title' }, n.pseudo ? (n.id === 'start' ? '工作流入口' : '工作流出口') : taskTitle(t ?? { id: n.id, attrs: n.attrs, prompt: n.prompt })),
        ])
      })

      const editField = (label, key, opts = {}) => React.createElement('label', { key, className: 'vc2-field' }, [
        React.createElement('span', { key: 'l', className: 'vc2-muted' }, label),
        opts.multiline
          ? React.createElement('textarea', {
              key: 'c', className: 'vc2-textarea', rows: opts.rows || 4, value: edit[key],
              onChange: (e) => setEdit((prev) => Object.assign({}, prev, { [key]: e.target.value })),
            })
          : React.createElement('input', {
              key: 'c', className: 'vc2-input', value: edit[key], placeholder: opts.placeholder || '', list: opts.list,
              onChange: (e) => setEdit((prev) => Object.assign({}, prev, { [key]: e.target.value })),
            }),
      ])

      let drawer = null
      if (edit !== null) {
        drawer = React.createElement('div', { key: 'edit', className: 'vc2-edit-drawer' }, [
          React.createElement('div', { key: 'h', className: 'vc2-row' }, [
            React.createElement('b', { key: 't' }, `编辑节点 ${edit.id}`),
            React.createElement('span', { key: 's', className: 'vc2-muted' }, '改完点“应用”，再点“保存”写入工作流文件'),
            React.createElement('div', { key: 'g', className: 'vc2-grow' }),
            React.createElement('button', { key: 'x', className: 'vc2-btn', onClick: () => setEdit(null) }, '取消'),
          ]),
          React.createElement('label', { key: 'p', className: 'vc2-field' }, [
            React.createElement('span', { key: 'l', className: 'vc2-muted' }, '提示词 prompt（支持 {input.xxx} / {节点id.output} 模板）'),
            React.createElement('textarea', {
              key: 'c', className: 'vc2-textarea', rows: 5, value: edit.prompt,
              onChange: (e) => setEdit((prev) => Object.assign({}, prev, { prompt: e.target.value })),
            }),
          ]),
          React.createElement('div', { key: 'grid', className: 'vc2-edit-grid' }, [
            editField('提供方（如 deepseek / ollama，留空=默认）', 'provider', { placeholder: 'deepseek' }),
            editField('模型（如 deepseek-flash / qwen3:8b，留空=默认）', 'model', { placeholder: 'deepseek-flash' }),
            editField('预设（standard / minimal，留空=按角色）', 'preset', { placeholder: 'standard' }),
            editField('思考强度 reasoning（low/medium/high）', 'reasoning', { placeholder: '留空=默认' }),
            editField('超时 timeout（如 600s）', 'timeout', { placeholder: '600s' }),
            React.createElement('label', { key: 'kind', className: 'vc2-field' }, [
              React.createElement('span', { key: 'l', className: 'vc2-muted' }, '节点类型'),
              React.createElement('select', {
                key: 'c', className: 'vc2-select', value: edit.kind,
                onChange: (e) => setEdit((prev) => Object.assign({}, prev, { kind: e.target.value })),
              }, [
                React.createElement('option', { key: 'a', value: 'agent' }, 'agent（派子智能体执行）'),
                React.createElement('option', { key: 'w', value: 'workflow' }, 'workflow（调用另一个工作流）'),
              ]),
            ]),
            edit.kind === 'workflow' && editField('子工作流文件', 'workflow', { placeholder: 'sub.vcwf' }),
            React.createElement('label', { key: 'retry', className: 'vc2-field' }, [
              React.createElement('span', { key: 'l', className: 'vc2-muted' }, '重试次数 retry'),
              React.createElement('input', {
                key: 'c', className: 'vc2-input', value: edit.retry,
                onChange: (e) => setEdit((prev) => Object.assign({}, prev, { retry: e.target.value })),
              }),
            ]),
            React.createElement('label', { key: 'temp', className: 'vc2-field' }, [
              React.createElement('span', { key: 'l', className: 'vc2-muted' }, '温度 temperature（0~2，留空默认）'),
              React.createElement('input', {
                key: 'c', className: 'vc2-input', value: edit.temperature,
                onChange: (e) => setEdit((prev) => Object.assign({}, prev, { temperature: e.target.value })),
              }),
            ]),
            React.createElement('label', { key: 'join', className: 'vc2-field' }, [
              React.createElement('span', { key: 'l', className: 'vc2-muted' }, '汇合方式 join'),
              React.createElement('select', {
                key: 'c', className: 'vc2-select', value: edit.join,
                onChange: (e) => setEdit((prev) => Object.assign({}, prev, { join: e.target.value })),
              }, [
                React.createElement('option', { key: 'a', value: 'all' }, 'all（等全部入边到达，默认）'),
                React.createElement('option', { key: 'b', value: 'any' }, 'any（任一条边到达即开始）'),
              ]),
            ]),
          ]),
          React.createElement('div', { key: 'btns', className: 'vc2-row' }, [
            React.createElement('button', { key: 'ok', className: 'vc2-btn primary', onClick: applyEdit }, '应用修改'),
            React.createElement('button', { key: 'del', className: 'vc2-btn danger', onClick: () => removeNode(edit.id) }, '删除这个节点'),
            React.createElement('div', { key: 'g', className: 'vc2-grow' }),
            React.createElement('button', { key: 'x2', className: 'vc2-btn', onClick: () => setEdit(null) }, '关闭'),
          ]),
        ])
      }

      const forms = []
      if (showAdd) {
        forms.push(React.createElement('div', { key: 'add', className: 'vc2-card' }, [
          React.createElement('div', { key: 'h', className: 'vc2-qtext' }, '添加节点'),
          React.createElement('div', { key: 'row', className: 'vc2-row' }, [
            React.createElement('input', { key: 'id', className: 'vc2-input', placeholder: '节点名（如 research）', value: addForm.id, onChange: (e) => setAddForm((p) => Object.assign({}, p, { id: e.target.value })) }),
            React.createElement('input', { key: 'pr', className: 'vc2-input', style: { flex: '1 1 260px' }, placeholder: '提示词 prompt', value: addForm.prompt, onChange: (e) => setAddForm((p) => Object.assign({}, p, { prompt: e.target.value })) }),
            React.createElement('button', { key: 'ok', className: 'vc2-btn primary', onClick: addNode }, '添加'),
            React.createElement('button', { key: 'no', className: 'vc2-btn', onClick: () => setShowAdd(false) }, '取消'),
          ]),
        ]))
      }
      if (showLink) {
        forms.push(React.createElement('div', { key: 'link', className: 'vc2-card' }, [
          React.createElement('div', { key: 'h', className: 'vc2-qtext' }, '添加连线（edge from -> to）'),
          React.createElement('div', { key: 'row', className: 'vc2-row' }, [
            React.createElement('input', { key: 'from', className: 'vc2-input', placeholder: 'from 节点', value: linkForm.from, onChange: (e) => setLinkForm((p) => Object.assign({}, p, { from: e.target.value })) }),
            React.createElement('span', { key: 'arrow' }), '→',
            React.createElement('input', { key: 'to', className: 'vc2-input', placeholder: 'to 节点', value: linkForm.to, onChange: (e) => setLinkForm((p) => Object.assign({}, p, { to: e.target.value })) }),
            React.createElement('input', { key: 'when', className: 'vc2-input', style: { flex: '1 1 200px' }, placeholder: 'when 条件表达式（留空=无条件）', value: linkForm.when, onChange: (e) => setLinkForm((p) => Object.assign({}, p, { when: e.target.value })) }),
            React.createElement('label', { key: 'ow', style: { display: 'flex', gap: 4, alignItems: 'center' } }, [
              React.createElement('input', { key: 'c', type: 'checkbox', checked: linkForm.otherwise, onChange: (e) => setLinkForm((p) => Object.assign({}, p, { otherwise: e.target.checked })) }),
              'otherwise',
            ]),
            React.createElement('button', { key: 'ok', className: 'vc2-btn primary', onClick: addLink }, '连线'),
            React.createElement('button', { key: 'no', className: 'vc2-btn', onClick: () => setShowLink(false) }, '取消'),
          ]),
          React.createElement('div', { key: 'hint', className: 'vc2-muted', style: { marginTop: 4 } }, 'when 例：research.ok、nodes.plan.ok || nodes.plan.skipped；otherwise 用于“前面失败时走这边”。'),
        ]))
      }

      return React.createElement('div', { className: 'vc2-graphedit' }, [
        React.createElement('div', { key: 'bar', className: 'vc2-row' }, [
          React.createElement('button', { key: 'zo', className: 'vc2-btn', onClick: () => setZoom((z) => Math.min(2.4, z * 1.15)) }, '放大'),
          React.createElement('button', { key: 'zi', className: 'vc2-btn', onClick: () => setZoom((z) => Math.max(0.35, z / 1.15)) }, '缩小'),
          React.createElement('button', { key: 'fit', className: 'vc2-btn', onClick: fitView }, '适应画布'),
          React.createElement('button', { key: 'add', className: 'vc2-btn', onClick: () => { setLocalErr(''); setShowAdd((v) => !v) } }, '＋ 节点'),
          React.createElement('button', { key: 'link', className: 'vc2-btn', onClick: () => { setLocalErr(''); setShowLink((v) => !v) } }, '＋ 连线'),
          React.createElement('div', { key: 'g', className: 'vc2-grow' }),
          dirty && React.createElement('span', { key: 'dirty', className: 'vc2-muted' }, '有未保存修改'),
          React.createElement('button', { key: 'save', className: 'vc2-btn primary', disabled: saving || !dirty, onClick: save }, saving ? '保存中…' : '保存到工作流'),
          dirty && React.createElement('button', { key: 'discard', className: 'vc2-btn', onClick: discard }, '放弃修改'),
        ]),
        localErr.length > 0 && React.createElement('div', { key: 'err', className: 'vc2-err' }, localErr),
        React.createElement('div', {
          key: 'canvas', ref: boxRef, className: 'vc2-graph vc2-graph-edit',
          onWheel: onWheel,
          onPointerDown: (e) => { setPanDrag({ sx: e.clientX, sy: e.clientY, px: pan.x, py: pan.y }) },
          style: { cursor: panDrag ? 'grabbing' : 'grab' },
        }, [
          React.createElement('div', {
            key: 'world', className: 'vc2-graph-world',
            style: { width: extentW, height: extentH, transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` },
          }, [
            React.createElement('svg', { key: 'svg', width: extentW, height: extentH, style: { position: 'absolute', left: 0, top: 0, overflow: 'visible' } }, lines),
            ...nodeEls,
          ]),
        ]),
        React.createElement('div', { key: 'hint', className: 'vc2-muted' }, '拖动节点改位置；滚轮缩放；拖空白处平移；右键（或双击）节点编辑 prompt / 模型 / 连入条件。'),
        ...forms,
        drawer,
      ])
    }

    function NodeDetail({ node, task, snapshot, onChanged, setError }) {
      const attrs = task ? task.attrs : (node.attrs || {})
      const [prompt, setPrompt] = useState(task ? task.prompt : (node.prompt || ''))
      const [join, setJoin] = useState(attrs.join || 'all')
      const [retry, setRetry] = useState(String(attrs.retry ?? 0))
      const [temperature, setTemperature] = useState(String(attrs.temperature ?? ''))
      const [injectText, setInjectText] = useState('')
      const [busy, setBusy] = useState(false)
      useEffect(() => {
        const t = task
        const a = t ? t.attrs : (node.attrs || {})
        setPrompt(t ? t.prompt : (node.prompt || ''))
        setJoin(a.join || 'all')
        setRetry(String(a.retry ?? 0))
        setTemperature(String(a.temperature ?? ''))
      }, [node.id])
      const call = async (path, body) => {
        setBusy(true)
        setError('')
        try {
          await api(path, { method: 'POST', body: JSON.stringify(body) })
          onChanged()
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }
      const running = Boolean(snapshot && snapshot.running)
      return React.createElement('div', { className: 'vc2-card' }, [
        React.createElement('div', { key: 'h', className: 'vc2-row' }, [
          React.createElement('strong', { key: 'id' }, `节点 ${node.id}`),
          React.createElement('span', { key: 's', className: 'vc2-muted' }, `状态 ${task ? task.status : 'pending'}`),
          running && React.createElement('button', { key: 'skip', className: 'vc2-btn', disabled: busy, onClick: () => call('/control', { op: 'skip', node: node.id }) }, '跳过'),
          running && React.createElement('button', { key: 'retry', className: 'vc2-btn', disabled: busy, onClick: () => call('/control', { op: 'retry', node: node.id }) }, '重试'),
        ]),
        React.createElement('div', { key: 'p', className: 'vc2-muted', style: { marginBottom: 4 } }, '提示词（prompt，支持 {表达式} 模板）'),
        React.createElement('textarea', {
          key: 'ta', className: 'vc2-textarea', rows: 7, value: prompt,
          onChange: (e) => setPrompt(e.target.value),
        }),
        React.createElement('div', { key: 'grid', className: 'vc2-kv' }, [
          React.createElement('span', { key: 'j' }, '汇总 join'),
          React.createElement('select', { key: 'jv', className: 'vc2-select', value: join, onChange: (e) => setJoin(e.target.value) }, [
            React.createElement('option', { key: 'all', value: 'all' }, 'all'),
            React.createElement('option', { key: 'any', value: 'any' }, 'any'),
          ]),
          React.createElement('span', { key: 'r' }, '重试 retry'),
          React.createElement('input', { key: 'rv', className: 'vc2-input', value: retry, onChange: (e) => setRetry(e.target.value) }),
          React.createElement('span', { key: 't' }, '温度 temperature'),
          React.createElement('input', { key: 'tv', className: 'vc2-input', value: temperature, placeholder: '0 ~ 2，留空默认', onChange: (e) => setTemperature(e.target.value) }),
        ]),
        React.createElement('div', { key: 'save', className: 'vc2-row' }, [
          React.createElement('button', {
            key: 'sv', className: 'vc2-btn primary', disabled: busy,
            onClick: () => {
              const next = Object.assign({}, attrs, { prompt, join })
              const r = Number(retry)
              if (Number.isFinite(r) && r >= 0) next.retry = Math.floor(r)
              const tv = temperature.trim()
              if (tv.length > 0 && Number.isFinite(Number(tv))) next.temperature = Number(tv)
              return call('/control', { op: 'setNode', node: node.id, attrs: next })
            },
          }, '保存节点属性'),
          React.createElement('span', { key: 'x', className: 'vc2-muted' }, '运行中保存会作用于后续节点/重试'),
        ]),
        running && React.createElement('div', { key: 'inj', className: 'vc2-row' }, [
          React.createElement('input', { key: 'ii', className: 'vc2-input', style: { flex: '1 1 180px' }, value: injectText, placeholder: '给运行中的节点注入一条消息', onChange: (e) => setInjectText(e.target.value) }),
          React.createElement('button', { key: 'ib', className: 'vc2-btn', disabled: busy || injectText.trim().length === 0, onClick: () => { const t = injectText; setInjectText(''); return call('/inject', { node: node.id, text: t }) } }, '注入'),
        ]),
        task && task.output ? React.createElement('div', { key: 'out', style: { marginTop: 8 } }, [
          React.createElement('div', { key: 'oh', className: 'vc2-muted' }, '最近输出'),
          React.createElement('pre', { key: 'oc', style: { whiteSpace: 'pre-wrap', fontSize: 11, margin: '4px 0 0', maxHeight: 180, overflow: 'auto' } }, task.output),
        ]) : null,
        task && task.error ? React.createElement('div', { key: 'er', className: 'vc2-err', style: { marginTop: 8 } }, task.error) : null,
      ])
    }

    function SourceEditor({ workflowName, source, setSource, onSaved, setError, snapshot }) {
      const [busy, setBusy] = useState('')
      const [msg, setMsg] = useState('')
      const validate = async () => {
        setBusy('validate')
        setError('')
        setMsg('')
        try {
          const res = await api('/validate', { method: 'POST', body: JSON.stringify({ source }) })
          setMsg(`校验通过：${res.graph.nodes.length} 个节点，${res.graph.edges.length} 条边`)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy('')
        }
      }
      const save = async () => {
        if (!workflowName) return
        setBusy('save')
        setError('')
        setMsg('')
        try {
          const res = await api('/workflow', { method: 'POST', body: JSON.stringify({ name: workflowName, source }) })
          setMsg(`已保存 ${res.name}（${res.graph.nodes.length} 节点）`)
          onSaved(res)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy('')
        }
      }
      return React.createElement('div', { className: 'vc2-card' }, [
        React.createElement('div', { key: 'h', className: 'vc2-row' }, [
          React.createElement('strong', { key: 'n' }, workflowName || '未选择流程'),
          React.createElement('div', { key: 'g', className: 'vc2-grow' }),
          React.createElement('button', { key: 'v', className: 'vc2-btn', disabled: busy.length > 0, onClick: validate }, busy === 'validate' ? '校验中…' : '校验'),
          React.createElement('button', { key: 's', className: 'vc2-btn primary', disabled: busy.length > 0 || !workflowName, onClick: save }, busy === 'save' ? '保存中…' : '保存流程'),
        ]),
        React.createElement('textarea', {
          key: 'src', className: 'vc2-textarea', rows: 18, spellCheck: false, value: source,
          onChange: (e) => setSource(e.target.value),
        }),
        msg.length > 0 && React.createElement('div', { key: 'm', className: 'vc2-muted', style: { marginTop: 6 } }, msg),
        React.createElement('div', { key: 'hint', className: 'vc2-muted', style: { marginTop: 6 } },
          '语法：workflow "名字" { input 名字 = "默认值"; node 节点 { kind agent; prompt "..."; } edge A -> B when nodes.A.ok; edge B -> C otherwise }'),
      ])
    }

    function EventList({ snapshot }) {
      const events = (snapshot && snapshot.events) || []
      if (events.length === 0) return React.createElement('div', { className: 'vc2-card vc2-muted' }, '暂无事件')
      return React.createElement('div', { className: 'vc2-card' }, events.slice(-120).map((ev, i) =>
        React.createElement('div', { key: i, className: 'vc2-event' }, typeof ev === 'string' ? ev : JSON.stringify(ev))))
    }


    function isNoiseMessage(text) {
      const t = String(text || '').trim()
      if (t.length === 0) return true
      return t.startsWith('<system-reminder>') || t.startsWith('[MNEMON]') || t.startsWith('MNEMON ') ||
        t.startsWith('Time sampled while preparing') || t.startsWith('User submitted a message') ||
        t.startsWith('User submitted a message.') || t.startsWith('User submitted a message;')
    }

    function OwnerTab() {
      const [owner, setOwner] = useState(null)
      const [messages, setMessages] = useState([])
      const [draft, setDraft] = useState('')
      const [busy, setBusy] = useState('')
      const [err, setErr] = useState('')
      const logRef = useRef(null)

      const pull = useCallback(async () => {
        try {
          const res = await api('/owner/messages?max=80')
          setMessages((res.messages ?? []).filter((m) => m.role === 'user' || m.role === 'assistant').filter((m) => !isNoiseMessage(m.text)))
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        try {
          const st = await api('/owner')
          setOwner(st.owner ?? null)
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
      }, [])

      useEffect(() => { pull() }, [pull])
      useEffect(() => {
        const timer = setInterval(pull, owner && owner.running ? 2000 : 5000)
        return () => clearInterval(timer)
      }, [pull, owner && owner.running])

      const start = async () => {
        setBusy('start'); setErr('')
        try { await api('/owner/start', { method: 'POST', body: JSON.stringify({}) }); await pull() }
        catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        finally { setBusy('') }
      }

      const send = async () => {
        const text = draft.trim()
        if (text.length === 0) return
        setBusy('send'); setErr('')
        try {
          await api('/owner/send', { method: 'POST', body: JSON.stringify({ text }) })
          setDraft('')
          await pull()
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        finally { setBusy('') }
      }

      const running = !!(owner && owner.running)
      const head = React.createElement('div', { key: 'h', className: 'vc2-row' }, [
        React.createElement('strong', { key: 't' }, '负责人会话'),
        React.createElement('span', { key: 's', className: 'vc2-muted' },
          owner && owner.configured ? `${owner.sessionId ?? ''} · ${running ? '运行中' : '空闲'}` : '尚未启动'),
        React.createElement('div', { key: 'g', className: 'vc2-grow' }),
        React.createElement('button', { key: 'r', className: 'vc2-btn', onClick: pull }, '刷新'),
        React.createElement('button', { key: 'st', className: 'vc2-btn primary', disabled: busy.length > 0 || (owner && owner.configured && running), onClick: start },
          busy === 'start' ? '启动中…' : (owner && owner.configured ? '已就绪' : '启动负责人')),
      ])

      const list = React.createElement('div', { key: 'log', className: 'vc2-owner-log', ref: logRef },
        messages.length === 0
          ? [React.createElement('div', { key: 'empty', className: 'vc2-muted' }, '还没有对话。启动负责人后可以直接交代任务。')]
          : messages.map((m, i) => React.createElement('div', { key: `${m.seq ?? i}-${i}`, className: `vc2-msg ${m.role}` }, [
            React.createElement('div', { key: 'w', className: 'who' }, m.role === 'user' ? '你' : '负责人'),
            m.text,
          ])))

      const input = React.createElement('div', { key: 'in', className: 'vc2-owner-in' }, [
        React.createElement('textarea', {
          key: 'ta', className: 'vc2-textarea', rows: 2, value: draft,
          placeholder: '和负责人讨论公司架构、排班、订单或进度…',
          onChange: (e) => setDraft(e.target.value),
          onKeyDown: (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') send() },
        }),
        React.createElement('button', { key: 'send', className: 'vc2-btn primary', disabled: busy.length > 0 || draft.trim().length === 0, onClick: send },
          busy === 'send' ? '发送中…' : '发送'),
      ])

      return React.createElement('div', { className: 'vc2-owner' }, [
        head,
        err.length > 0 && React.createElement('div', { key: 'err', className: 'vc2-err' }, err),
        React.createElement('div', { key: 'hint', className: 'vc2-muted' }, 'Ctrl+Enter 发送。负责人是真实 DSH 会话，会自己拆解、派工并汇报。'),
        list,
        input,
      ])
    }


    function ClarifyBoard({ history }) {
      const [rounds, setRounds] = useState([])
      const [busy, setBusy] = useState('')
      const [err, setErr] = useState('')
      const [menu, setMenu] = useState(null)
      const [editing, setEditing] = useState(null)
      const [edits, setEdits] = useState({})
      const [explains, setExplains] = useState({})
      const [customs, setCustoms] = useState({})

      const pull = useCallback(async () => {
        try {
          const res = await api('/clarify')
          setRounds(res.rounds ?? [])
          setErr('')
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
      }, [])

      useEffect(() => { pull() }, [pull])
      useEffect(() => {
        const t = setInterval(pull, 2500)
        return () => clearInterval(t)
      }, [pull])
      useEffect(() => {
        if (menu === null) return
        const close = () => setMenu(null)
        const id = setTimeout(() => document.addEventListener('click', close, { once: true }), 0)
        return () => { clearTimeout(id); document.removeEventListener('click', close) }
      }, [menu])

      const answer = async (roundId, qid, optionId, custom) => {
        setBusy(roundId)
        try {
          await api('/clarify/answer', { method: 'POST', body: JSON.stringify({ roundId, qid, optionId, custom: custom ?? '' }) })
          await pull()
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        finally { setBusy('') }
      }

      const approve = async (roundId) => {
        setBusy(roundId)
        try {
          await api('/clarify/approve', { method: 'POST', body: JSON.stringify({ roundId }) })
          await pull()
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        finally { setBusy('') }
      }

      const explain = async (roundId, qid, optionId) => {
        setMenu(null)
        setBusy(`${roundId}:${qid}:${optionId}`)
        try {
          const res = await api('/clarify/explain', { method: 'POST', body: JSON.stringify({ roundId, qid, optionId }) })
          setExplains((prev) => Object.assign({}, prev, { [`${roundId}:${qid}:${optionId}`]: res.text ?? '' }))
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        finally { setBusy('') }
      }

      const shown = rounds.filter((r) => history || r.status === 'open')
      if (shown.length === 0) {
        if (!history) return null
        return React.createElement('div', { className: 'vc2-card vc2-muted' }, '还没有澄清记录。负责人有需要你拍板的问题时会放在这里。')
      }

      const cards = shown.map((round) => {
        const open = round.status === 'open'
        const answers = round.answers || {}
        const answered = round.questions.every((q) => answers[q.id])
        return React.createElement('div', { key: round.id, className: 'vc2-clarify-card' }, [
          React.createElement('div', { key: 'head', className: 'vc2-clarify-head' }, [
            React.createElement('span', { key: 't', className: 'vc2-clarify-title' }, round.title),
            React.createElement('span', { key: 's', className: 'vc2-muted' }, open ? '等你拍板' : round.status === 'answered' ? '已回答' : '已关闭'),
            React.createElement('div', { key: 'g', className: 'vc2-grow' }),
            open && React.createElement('button', {
              key: 'all', className: 'vc2-btn primary', disabled: busy === round.id,
              onClick: () => approve(round.id), title: '按每个问题的推荐项（★）一次性全部通过',
            }, busy === round.id ? '提交中…' : '一键全部通过'),
          ]),
          round.context && React.createElement('div', { key: 'ctx', className: 'vc2-clarify-ctx' }, round.context),
          ...round.questions.map((q) => {
            const picked = answers[q.id]
            return React.createElement('div', { key: q.id, className: 'vc2-clarify-q' }, [
              React.createElement('div', { key: 'qt', className: 'vc2-clarify-qtext' }, `${q.text}${q.hint ? `（${q.hint}）` : ''}`),
              ...q.options.map((o) => {
                const key = `${round.id}:${q.id}:${o.id}`
                const shownLabel = edits[key] ?? o.label
                const pickedHere = picked && picked.optionId === o.id
                const editingHere = editing !== null && editing.key === key
                const exp = explains[key]
                if (editingHere) {
                  return React.createElement('div', { key, className: 'vc2-opt-edit' }, [
                    React.createElement('input', {
                      key: 'in', className: 'vc2-input', value: editing.text, autoFocus: true,
                      onChange: (e) => setEditing({ key, text: e.target.value }),
                      onKeyDown: (e) => {
                        if (e.key === 'Enter' && editing.text.trim().length > 0) { setEdits((prev) => Object.assign({}, prev, { [key]: editing.text.trim() })); setEditing(null) }
                        if (e.key === 'Escape') setEditing(null)
                      },
                    }),
                    React.createElement('button', { key: 'ok', className: 'vc2-btn primary', onClick: () => { if (editing.text.trim().length > 0) { setEdits((prev) => Object.assign({}, prev, { [key]: editing.text.trim() })); setEditing(null) } } }, '保存'),
                    React.createElement('button', { key: 'no', className: 'vc2-btn', onClick: () => setEditing(null) }, '取消'),
                  ])
                }
                return React.createElement('div', {
                  key, className: `vc2-opt${pickedHere ? ' picked' : ''}`,
                  onClick: () => { if (open && busy.length === 0) answer(round.id, q.id, o.id, edits[key] ?? '') },
                  onContextMenu: (e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, roundId: round.id, qid: q.id, optionId: o.id, label: shownLabel, key }) },
                }, [
                  React.createElement('div', { key: 'body' }, [
                    React.createElement('div', { key: 'lab', className: 'lab' }, [
                      pickedHere ? '✓ ' : '',
                      shownLabel,
                      o.recommended ? React.createElement('span', { key: 'st', className: 'star' }, '★ 推荐') : null,
                    ]),
                    o.detail && React.createElement('div', { key: 'det', className: 'det' }, o.detail),
                    exp && React.createElement('div', { key: 'exp', className: 'exp' }, exp),
                  ]),
                ])
              }),
              open && React.createElement('div', { key: 'custom', className: 'vc2-opt-custom' }, [
                React.createElement('input', {
                  key: 'ci', className: 'vc2-input', placeholder: '都不能选？自己写一个答案…',
                  value: customs[`${round.id}:${q.id}`] ?? '',
                  onChange: (e) => setCustoms((prev) => Object.assign({}, prev, { [`${round.id}:${q.id}`]: e.target.value })),
                  onKeyDown: (e) => {
                    const text = (customs[`${round.id}:${q.id}`] ?? '').trim()
                    if (e.key === 'Enter' && text.length > 0) { answer(round.id, q.id, null, text) }
                  },
                }),
                React.createElement('button', {
                  key: 'cb', className: 'vc2-btn',
                  onClick: () => {
                    const text = (customs[`${round.id}:${q.id}`] ?? '').trim()
                    if (text.length > 0) answer(round.id, q.id, null, text)
                  },
                }, '提交答案'),
              ]),
              picked && React.createElement('div', { key: 'ans', className: 'vc2-muted', style: { marginTop: 4 } },
                `已选：${picked.custom && picked.custom.length > 0 ? picked.custom : (q.options.find((o) => o.id === picked.optionId)?.label ?? picked.optionId ?? '')}`),
            ])
          }),
          !open && !answered && React.createElement('div', { key: 'closed', className: 'vc2-muted' }, '这轮已关闭，未回答。'),
        ])
      })

      return React.createElement('div', { className: history ? '' : 'vc2-clarify' }, [
        history && React.createElement('div', { key: 'h', className: 'vc2-muted', style: { marginBottom: 8 } }, '右键（长按）选项可改文字或让负责人解释；「一键全部通过」只作用于这一轮。'),
        err.length > 0 && React.createElement('div', { key: 'err', className: 'vc2-err' }, err),
        ...cards,
        menu && React.createElement('div', {
          key: 'menu', className: 'vc2-menu', style: { left: menu.x, top: menu.y },
          onClick: (e) => e.stopPropagation(),
        }, [
          React.createElement('button', { key: 'edit', onClick: () => { setEditing({ key: menu.key, text: menu.label }); setMenu(null) } }, '改这个选项的文字…'),
          React.createElement('button', { key: 'exp', onClick: () => explain(menu.roundId, menu.qid, menu.optionId) }, '让负责人解释这个选项'),
        ]),
      ])
    }

    // --------------------------------------------------------- main panel
    function MessagesTab() {
      const [list, setList] = useState([])
      const [text, setText] = useState('')
      const [to, setTo] = useState('user')
      const [err, setErr] = useState('')
      const [msg, setMsg] = useState('')

      const pull = useCallback(async () => {
        try {
          const res = await api('/messages')
          setList(res.messages ?? [])
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
      }, [])

      useEffect(() => { pull() }, [pull])

      const send = async () => {
        const body = text.trim()
        if (body.length === 0) return
        setErr(''); setMsg('')
        try {
          const res = await api('/messages', { method: 'POST', body: JSON.stringify({ action: 'send', to, text: body }) })
          if (res.ok === false) setErr(res.error ?? '发送失败')
          else { setMsg(`已发送（${res.message ? res.message.id : 'ok'}）`); setText(''); pull() }
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
      }

      const markRead = async () => {
        try { await api('/messages', { method: 'POST', body: JSON.stringify({ action: 'read' }) }); pull() } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
      }

      return React.createElement('div', { className: 'vc2-messages' }, [
        React.createElement('div', { key: 'bar', className: 'vc2-row' }, [
          React.createElement('input', { key: 'to', className: 'vc2-input', value: to, onChange: (e) => setTo(e.target.value), placeholder: '收件人：user 或运行中的节点 id' }),
          React.createElement('input', { key: 'text', className: 'vc2-input', value: text, onChange: (e) => setText(e.target.value), placeholder: '消息内容', onKeyDown: (e) => { if (e.key === 'Enter') send() } }),
          React.createElement('button', { key: 'send', className: 'vc2-btn', onClick: send }, '发送'),
          React.createElement('button', { key: 'read', className: 'vc2-btn', onClick: markRead }, '全部已读'),
          React.createElement('button', { key: 'ref', className: 'vc2-btn', onClick: pull }, '刷新'),
        ]),
        msg.length > 0 && React.createElement('div', { key: 'msg', className: 'vc2-ok' }, msg),
        err.length > 0 && React.createElement('div', { key: 'err', className: 'vc2-err' }, err),
        React.createElement('div', { key: 'list', className: 'vc2-card', style: { maxHeight: 320, overflow: 'auto' } }, list.length === 0
          ? React.createElement('div', { className: 'vc2-muted' }, '还没有消息。子代理可用 virtualcompany_v2_message 给用户发直接消息，或给其它运行中的节点发消息。')
          : list.map((m) => React.createElement('div', { key: m.id, style: { padding: '6px 0', borderBottom: '1px solid rgba(128,128,128,0.25)', fontSize: 12, whiteSpace: 'pre-wrap' } }, `[${new Date(m.at).toLocaleTimeString()}] ${m.from} → ${m.to}: ${m.text}`))),
      ])
    }

    function QuotaTab() {
      const [quota, setQuota] = useState(null)
      const [budget, setBudget] = useState('')
      const [err, setErr] = useState('')
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState('')
      const [providers, setProviders] = useState([])
      const [sel, setSel] = useState('')
      const [markdown, setMarkdown] = useState('')
      const [pacing, setPacing] = useState(null)

      const pull = useCallback(async () => {
        try {
          const res = await api('/quota')
          setQuota(res)
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        try {
          const res = await api('/providers')
          const list = res.providers ?? []
          setProviders(list)
          setSel((prev) => prev || (list[0] ? list[0].id : ''))
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        try {
          const res = await api('/panel')
          setPacing(res?.snapshot?.pacing ?? null)
        } catch (e) { /* pacing info is optional */ }
      }, [])

      useEffect(() => { pull() }, [pull])
      useEffect(() => {
        if (quota !== null && budget === '') setBudget(String(quota.weeklyBudgetCny ?? 0))
      }, [quota])

      const loadProvider = async (id) => {
        setSel(id); setErr(''); setMsg('')
        try {
          const res = await api('/providers', { method: 'POST', body: JSON.stringify({ action: 'read', id }) })
          setMarkdown(res.markdown ?? '')
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
      }

      useEffect(() => {
        if (sel.length > 0) loadProvider(sel)
      }, [sel])

      const saveBudget = async () => {
        const value = Number(budget)
        if (!Number.isFinite(value) || value < 0) { setErr('预算必须是非负数字'); return }
        setBusy('budget'); setErr(''); setMsg('')
        try {
          const res = await api('/quota', { method: 'POST', body: JSON.stringify({ weeklyBudgetCny: value }) })
          setQuota(res); setMsg(value > 0 ? `本周预算已设为 ¥${value}，超出预算后新流程会被拒绝启动。` : '已设为不限额。')
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        finally { setBusy('') }
      }

      const resetSpent = async () => {
        setBusy('reset'); setErr(''); setMsg('')
        try {
          const res = await api('/quota', { method: 'POST', body: JSON.stringify({ reset: true }) })
          setQuota(res); setMsg('本周账本已清零。')
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        finally { setBusy('') }
      }

      const refreshProviders = async () => {
        setBusy('providers'); setErr(''); setMsg('')
        try {
          await api('/providers', { method: 'POST', body: JSON.stringify({ action: 'refresh' }) })
          await pull(); setMsg('已为没有情报卡的 provider 生成骨架卡。')
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        finally { setBusy('') }
      }

      const saveProvider = async () => {
        if (sel.length === 0) return
        setBusy('save'); setErr(''); setMsg('')
        try {
          await api('/providers', { method: 'POST', body: JSON.stringify({ action: 'save', id: sel, markdown }) })
          await pull(); setMsg(`已保存 ${sel} 的情报卡。`)
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
        finally { setBusy('') }
      }

      const q = quota ?? {}
      const budgetSet = q.weeklyBudgetCny > 0
      const pct = budgetSet ? Math.max(0, Math.min(100, Number(q.usedPct ?? 0))) : 0
      const head = React.createElement('div', { key: 'qh', className: 'vc2-row' }, [
        React.createElement('strong', { key: 't' }, '本周配额'),
        React.createElement('span', { key: 'w', className: 'vc2-muted' }, q.weekKey ? `ISO ${q.weekKey}` : ''),
        React.createElement('div', { key: 'g', className: 'vc2-grow' }),
        React.createElement('button', { key: 'r', className: 'vc2-btn', onClick: () => { pull(); setMsg('') } }, '刷新'),
      ])

      const nums = React.createElement('div', { key: 'qn', className: 'vc2-quota-grid' }, [
        React.createElement('div', { key: 'b', className: 'vc2-card' }, [
          React.createElement('div', { key: 'l', className: 'vc2-muted' }, '本周预算'),
          React.createElement('div', { key: 'v', className: 'vc2-quota-num' }, budgetSet ? `¥${q.weeklyBudgetCny}` : '不限额'),
        ]),
        React.createElement('div', { key: 's', className: 'vc2-card' }, [
          React.createElement('div', { key: 'l', className: 'vc2-muted' }, '已用'),
          React.createElement('div', { key: 'v', className: 'vc2-quota-num' }, `¥${q.spentCny ?? 0}`),
        ]),
        React.createElement('div', { key: 'r', className: 'vc2-card' }, [
          React.createElement('div', { key: 'l', className: 'vc2-muted' }, '剩余'),
          React.createElement('div', { key: 'v', className: 'vc2-quota-num' }, budgetSet ? `¥${q.remainingCny ?? 0}` : '—'),
        ]),
      ])

      const bar = React.createElement('div', { key: 'qb', className: `vc2-quota-bar${pct >= 80 ? ' warn' : ''}` },
        React.createElement('i', { style: { width: `${pct}%` } }))

      const controls = React.createElement('div', { key: 'qc', className: 'vc2-row' }, [
        React.createElement('span', { key: 'l', className: 'vc2-muted' }, '设定本周预算（¥，0 = 不限额）'),
        React.createElement('input', {
          key: 'i', className: 'vc2-input', style: { width: '110px' }, type: 'number', min: 0, step: 0.01,
          value: budget, onChange: (e) => setBudget(e.target.value),
        }),
        React.createElement('button', { key: 'b', className: 'vc2-btn primary', disabled: busy.length > 0, onClick: saveBudget },
          busy === 'budget' ? '保存中…' : '设为预算'),
        React.createElement('button', { key: 'rs', className: 'vc2-btn', disabled: busy.length > 0, onClick: resetSpent }, '清零本周账本'),
      ])

      const pacingText = pacing === null
        ? '最近一次运行没有配速信息（未启动或旧版本）。'
        : `最近一次运行：并发上限 ${pacing.maxConcurrency ?? '?'} · ${
            pacing.reason === 'unlimited' ? '无预算限制'
            : pacing.reason === 'no-quota' ? '未读取配额'
            : pacing.reason === 'budget-limited' ? `预算限制（剩余 ¥${pacing.remainingCny} / 单节点约 ¥${pacing.perNodeCny}）`
            : pacing.reason === 'exhausted' ? '配额耗尽，已拒绝启动'
            : String(pacing.reason ?? '未知')}${pacing.message ? ' · ' + pacing.message : ''}`
      const pacingCard = React.createElement('div', { key: 'qpc', className: 'vc2-card' }, [
        React.createElement('div', { key: 'h', className: 'vc2-row' }, [
          React.createElement('strong', { key: 't' }, '运行配速'),
          React.createElement('span', { key: 'm', className: 'vc2-muted' }, '启动流程时按本周预算自动决定实际并发上限'),
        ]),
        React.createElement('div', { key: 'v', className: 'vc2-muted' }, pacingText),
      ])

      const entries = Array.isArray(q.entries) ? q.entries.slice(-12).reverse() : []
      const entryList = React.createElement('div', { key: 'qe', className: 'vc2-card' }, [
        React.createElement('div', { key: 'h', className: 'vc2-row' }, [
          React.createElement('strong', { key: 't' }, '最近记账'),
          React.createElement('span', { key: 'c', className: 'vc2-muted' }, `共 ${q.entryCount ?? 0} 条 · 按 80% 缓存命中 / 20% 未命中计价`),
        ]),
        ...(entries.length === 0
          ? [React.createElement('div', { key: 'empty', className: 'vc2-muted' }, '还没有记账。流程节点跑完后会按模型单价记账。')]
          : entries.map((e, i) => React.createElement('div', { key: `${e.node ?? i}-${i}`, className: 'vc2-quota-entry' }, [
              React.createElement('span', { key: 'n', style: { minWidth: '90px' } }, e.node || '-'),
              React.createElement('span', { key: 'm', className: 'vc2-muted' }, `${e.provider || '?'}/${e.model || '?'}`),
              React.createElement('span', { key: 't', className: 'vc2-muted' }, `in=${e.tokensIn ?? 0}${e.tokensEstimated ? '≈' : ''} out=${e.tokensOut ?? 0}${e.cachedIn > 0 ? ` cache=${e.cachedIn}` : ''}`),
              React.createElement('div', { key: 'g', className: 'vc2-grow' }),
              React.createElement('span', { key: 'c' }, `¥${e.cny ?? 0}${e.priced === false ? '（未知单价）' : ''}`),
            ]))),
      ])

      const providerButtons = providers.map((p) => React.createElement('button', {
        key: p.id, className: `vc2-btn${sel === p.id ? ' on' : ''}`, title: p.name,
        onClick: () => loadProvider(p.id),
      }, `${p.name || p.id}${p.hasCard ? '' : '（无卡）'}`))

      const providerBox = React.createElement('div', { key: 'qp', className: 'vc2-card' }, [
        React.createElement('div', { key: 'h', className: 'vc2-row' }, [
          React.createElement('strong', { key: 't' }, 'Provider 情报卡'),
          React.createElement('span', { key: 'm', className: 'vc2-muted' }, '负责人开局研究 provider 后写在这里；模型单价/限速/坑都记在这'),
          React.createElement('div', { key: 'g', className: 'vc2-grow' }),
          React.createElement('button', { key: 'rf', className: 'vc2-btn', disabled: busy.length > 0, onClick: refreshProviders },
            busy === 'providers' ? '生成中…' : '生成缺失卡'),
        ]),
        providers.length === 0
          ? React.createElement('div', { key: 'empty', className: 'vc2-muted' }, '宿主还没有可用的 provider 列表（需要 llm 服务）。')
          : React.createElement('div', { key: 'list', className: 'vc2-provider-list' }, providerButtons),
        sel.length > 0 && React.createElement('div', { key: 'ed' }, [
          React.createElement('div', { key: 'sel', className: 'vc2-muted', style: { margin: '4px 0' } }, `编辑 ${sel}.md`),
          React.createElement('textarea', {
            key: 'ta', className: 'vc2-textarea', rows: 10, value: markdown,
            placeholder: '记录该 provider 的模型、价格、限速、注意事项…',
            onChange: (e) => setMarkdown(e.target.value),
          }),
          React.createElement('div', { key: 'btns', className: 'vc2-row' }, [
            React.createElement('button', { key: 'save', className: 'vc2-btn primary', disabled: busy.length > 0, onClick: saveProvider },
              busy === 'save' ? '保存中…' : '保存情报卡'),
          ]),
        ]),
      ])

      return React.createElement('div', { className: 'vc2-owner' }, [
        head,
        err.length > 0 && React.createElement('div', { key: 'err', className: 'vc2-err' }, err),
        msg.length > 0 && React.createElement('div', { key: 'msg', className: 'vc2-muted' }, msg),
        nums,
        bar,
        React.createElement('div', { key: 'state', className: 'vc2-muted' }, q.exhausted
          ? '本周配额已用尽：新流程会被拒绝启动，调高预算或等下周重置。'
          : (budgetSet ? `预算已启用：超预算拒绝启动流程 · 已用 ${q.usedPct ?? 0}%` : '未设预算：流程不被拦截，但仍会记账。')),
        controls,
        pacingCard,
        entryList,
        providerBox,
      ])
    }


    function MachinesTab() {
      const [machines, setMachines] = useState([])
      const [err, setErr] = useState('')
      const [msg, setMsg] = useState('')
      const [form, setForm] = useState({ id: '', label: '', kind: 'ssh', target: '', distro: 'Ubuntu' })

      const pull = useCallback(async () => {
        try {
          const res = await api('/machines')
          setMachines(res.machines ?? [])
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
      }, [])
      useEffect(() => { pull() }, [pull])

      const post = async (body) => {
        setErr(''); setMsg('')
        try {
          const res = await api('/machines', { method: 'POST', body: JSON.stringify(body) })
          if (!res.ok) { setErr(res.error ?? '操作失败'); return }
          setMachines(res.machines ?? [])
          setMsg('已保存机器列表。')
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
      }

      const kindLabel = (k) => (k === 'host' ? '本机' : (k === 'wsl' ? 'WSL' : 'SSH 远程'))
      const list = React.createElement('div', { key: 'list', className: 'vc2-card' }, [
        React.createElement('div', { key: 'h', className: 'vc2-row' }, [
          React.createElement('strong', { key: 't' }, '机器列表'),
          React.createElement('span', { key: 'm', className: 'vc2-muted' }, '在工作流 shell 节点里写 machine "ssh:<target>" 或 machine "wsl"'),
          React.createElement('div', { key: 'g', className: 'vc2-grow' }),
          React.createElement('button', { key: 'r', className: 'vc2-btn', onClick: () => { pull(); setMsg('') } }, '刷新'),
        ]),
        machines.length === 0
          ? React.createElement('div', { key: 'empty', className: 'vc2-muted' }, '还没有机器。')
          : machines.map((m) => React.createElement('div', { key: m.id, className: 'vc2-quota-entry' }, [
              React.createElement('strong', { key: 'i', style: { minWidth: '110px' } }, m.id),
              React.createElement('span', { key: 'k', className: 'vc2-muted' }, kindLabel(m.kind)),
              React.createElement('span', { key: 't', className: 'vc2-muted' }, m.kind === 'ssh' ? `→ ${m.target}` : (m.kind === 'wsl' ? `distro ${m.distro}` : '')),
              React.createElement('span', { key: 'l', className: 'vc2-muted' }, m.label || ''),
              React.createElement('div', { key: 'g', className: 'vc2-grow' }),
              React.createElement('button', { key: 'rm', className: 'vc2-btn', onClick: () => post({ action: 'remove', id: m.id }) }, '删除'),
            ])),
      ])

      const field = (key, placeholder, width) => React.createElement('input', {
        key, className: 'vc2-input', style: { width: width || '140px' }, placeholder, value: form[key],
        onChange: (e) => setForm((prev) => ({ ...prev, [key]: e.target.value })),
      })

      const addForm = React.createElement('div', { key: 'add', className: 'vc2-card' }, [
        React.createElement('div', { key: 'h', className: 'vc2-row' }, [
          React.createElement('strong', { key: 't' }, '添加机器'),
        ]),
        React.createElement('div', { key: 'r1', className: 'vc2-row' }, [
          field('id', 'id（如 gpu-box）'),
          field('label', '显示名（可选）'),
          React.createElement('select', {
            key: 'kind', className: 'vc2-input', value: form.kind,
            onChange: (e) => setForm((prev) => ({ ...prev, kind: e.target.value })),
          }, ['ssh', 'wsl', 'host'].map((k) => React.createElement('option', { key: k, value: k }, kindLabel(k)))),
        ]),
        form.kind === 'ssh'
          ? React.createElement('div', { key: 'r2', className: 'vc2-row' }, [
              field('target', 'target（如 user@192.168.1.10）', '300px'),
            ])
          : (form.kind === 'wsl'
            ? React.createElement('div', { key: 'r3', className: 'vc2-row' }, [field('distro', 'WSL 发行版（默认 Ubuntu）', '220px')])
            : React.createElement('div', { key: 'r4', className: 'vc2-row' }, [])),
        React.createElement('div', { key: 'btns', className: 'vc2-row' }, [
          React.createElement('button', { key: 'a', className: 'vc2-btn primary', onClick: () => post({ action: 'add', machine: form }) }, '添加'),
          React.createElement('button', { key: 'rs', className: 'vc2-btn', onClick: () => post({ action: 'reset' }) }, '恢复默认'),
          React.createElement('span', { key: 'hint', className: 'vc2-muted' }, 'ssh 需要预先配好免密登录；host/wsl 无需额外配置'),
        ]),
      ])

      return React.createElement('div', { className: 'vc2-owner' }, [
        err.length > 0 && React.createElement('div', { key: 'err', className: 'vc2-err' }, err),
        msg.length > 0 && React.createElement('div', { key: 'msg', className: 'vc2-muted' }, msg),
        list,
        addForm,
      ])
    }

    function VirtualCompanyPanel() {
      const { snapshot, error, refresh } = useSnapshot(2500)
      const [workflows, setWorkflows] = useState([])
      const [workflowName, setWorkflowName] = useState('')
      const [source, setSource] = useState('')
      const [graph, setGraph] = useState(null)
      const [tab, setTab] = useState('graph')
      const [selected, setSelected] = useState(null)
      const [uiError, setUiError] = useState('')
      const [cwd, setCwd] = useState('')
      const [inputValues, setInputValues] = useState({})

      const loadWorkflows = useCallback(async (pick) => {
        try {
          const res = await api('/workflows')
          setWorkflows(res.workflows ?? [])
          if (!res.binary) setUiError('未找到 vcflow 解释器（bin/vcflow.exe）：请先编译 Rust 或放置预编译二进制')
          const names = (res.workflows ?? []).map((w) => w.name)
          setWorkflowName((prev) => {
            const want = pick ?? prev
            if (want && names.includes(want)) return want
            return names[0] ?? ''
          })
        } catch (err) {
          setUiError(err instanceof Error ? err.message : String(err))
        }
      }, [])
      useEffect(() => { loadWorkflows() }, [loadWorkflows])
      useEffect(() => {
        if (!workflowName) { setSource(''); setGraph(null); return }
        let alive = true
        api(`/workflow?name=${encodeURIComponent(workflowName)}`).then((res) => {
          if (!alive) return
          setSource(res.source ?? '')
          setGraph(res.graph ?? null)
          setSelected(null)
          const ins = (res.graph && Array.isArray(res.graph.inputs)) ? res.graph.inputs : []
          const init = {}
          for (const i of ins) init[i.name] = i.default ?? ''
          setInputValues(init)
        }).catch((err) => { if (alive) setUiError(err instanceof Error ? err.message : String(err)) })
        return () => { alive = false }
      }, [workflowName])

      const tasks = deriveTasks(snapshot)
      const selTask = selected ? tasks.find((t) => t.id === selected) : null
      const selNode = selected && graph ? graph.nodes.find((n) => n.id === selected) : null
      const runState = snapshot && snapshot.state && snapshot.state.run ? snapshot.state.run : null
      const errText = [error, uiError].filter((x) => x).join('\n')

      const newWorkflow = () => {
        const name = prompt('新流程文件名（例如 feature.vcwf）')
        if (!name) return
        const template = `workflow "${name.replace(/\.vcwf$/, '')}" {\n  input topic = "主题"\n  node plan {\n    prompt "请为 {topic} 写一份计划，输出要点"\n  }\n  node build {\n    prompt "按照 {plan.output} 完成实现"\n    retry 1\n  }\n  edge start -> plan\n  edge plan -> build when plan.ok\n  edge plan -> build otherwise\n  edge build -> end\n}\n`
        setWorkflowName(name.endsWith('.vcwf') ? name : `${name}.vcwf`)
        setSource(template)
        setGraph(null)
        setTab('source')
      }

      const head = React.createElement('div', { key: 'head', className: 'vc2-head' }, [
        React.createElement('span', { key: 't', className: 'vc2-title' }, [
          React.createElement('span', { key: 'd', className: 'vc2-dot' }),
          '虚拟公司',
          React.createElement('span', { key: 'sub', className: 'vc2-muted' }, 'v2 · Rust 工作流'),
        ]),
        React.createElement('div', { key: 'g', className: 'vc2-grow' }),
        React.createElement('select', {
          key: 'sel', className: 'vc2-select', value: workflowName,
          onChange: (e) => setWorkflowName(e.target.value),
        }, workflows.map((w) => React.createElement('option', { key: w.name, value: w.name }, w.title || w.name))),
        React.createElement('button', { key: 'new', className: 'vc2-btn', onClick: newWorkflow }, '新建'),
        React.createElement('button', { key: 'ref', className: 'vc2-btn', onClick: () => { refresh(); loadWorkflows() } }, '刷新'),
      ])

      const tabs = React.createElement('div', { key: 'tabs', className: 'vc2-tabs' }, [
        ['owner', '负责人'], ['quota', '配额'], ['machines', '机器'], ['clarify', '澄清'], ['messages', '消息'], ['graph', '节点图'], ['source', '流程源码'], ['log', `事件 ${(snapshot && snapshot.events ? snapshot.events.length : 0)}`],
      ].map(([id, label]) => React.createElement('button', {
        key: id, className: `vc2-tab${tab === id ? ' on' : ''}`, onClick: () => setTab(id),
      }, label)))

      let body = null
      if (tab === 'graph') {
        body = React.createElement('div', { key: 'body' }, [
          graph && graph.nodes && graph.nodes.length > 0
            ? React.createElement(GraphEditor, {
                key: 'graph', graph, tasks, selected, onSelect: setSelected, workflowName, setError: setUiError,
                onSaved: (res, source) => { setSource(source); setGraph(res.graph ?? graph); setSelected(null); refresh(); loadWorkflows() },
              })
            : React.createElement('div', { key: 'empty', className: 'vc2-card vc2-muted' }, '还没有节点图：在「流程源码」里写一个 workflow，或点「新建」。'),
          selNode && React.createElement(NodeDetail, {
            key: 'detail', node: selNode, task: selTask, snapshot, onChanged: refresh, setError: setUiError,
          }),
        ])
      } else if (tab === 'source') {
        body = React.createElement(SourceEditor, {
          key: 'body', workflowName, source, setSource, snapshot, setError: setUiError,
          onSaved: (res) => { setGraph(res.graph); setSelected(null); refresh(); loadWorkflows() },
        })
      } else if (tab === 'owner') {
        body = React.createElement(OwnerTab, { key: 'body' })
      } else if (tab === 'quota') {
        body = React.createElement(QuotaTab, { key: 'body' })
      } else if (tab === 'machines') {
        body = React.createElement(MachinesTab, { key: 'body' })
      } else if (tab === 'clarify') {
        body = React.createElement(ClarifyBoard, { key: 'body', history: true })
      } else if (tab === 'messages') {
        body = React.createElement(MessagesTab, { key: 'body' })
      } else {
        body = React.createElement(EventList, { key: 'body', snapshot })
      }

      const graphInputs = graph && Array.isArray(graph.inputs) ? graph.inputs : []
      return React.createElement(PanelBoundary, null, React.createElement('div', { className: 'vc2-wrap' }, [
        StyleTag(),
        head,
        errText.length > 0 && React.createElement('div', { key: 'err', className: 'vc2-err' }, errText),
        React.createElement(ClarifyBoard, { key: 'clarify-open', history: false }),
        React.createElement(RunControls, {
          key: 'run', snapshot, workflowName, onChanged: refresh, error: uiError, setError: setUiError,
          cwd, setCwd, graphInputs, inputValues,
          setInputValue: (name, value) => setInputValues((prev) => Object.assign({}, prev, { [name]: value })),
        }),
        tabs,
        body,
      ]))
    }

    function VirtualCompanyIcon({ size = 16 }) {
      return React.createElement('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true',
      }, [
        React.createElement('rect', { key: 'a', x: 1.5, y: 1.5, width: 6, height: 6, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.2 }),
        React.createElement('rect', { key: 'b', x: 8.5, y: 8.5, width: 6, height: 6, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.2 }),
        React.createElement('path', { key: 'c', d: 'M7.5 4.5h3.2a1.8 1.8 0 0 1 1.8 1.8v2.2', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
      ])
    }

    // ------------------------------------------------- right sidebar tab
    function TasksTab() {
      const { snapshot, error } = useSnapshot(2000)
      const [open, setOpen] = useState(null)
      const tasks = deriveTasks(snapshot)
      const current = tasks.find((t) => t.status === 'running') ?? null
      const state = snapshot && snapshot.state && snapshot.state.run ? snapshot.state.run : null
      const doneCount = tasks.filter((t) => t.status === 'done').length
      const head = React.createElement('div', { key: 'h', className: 'vc2-rt-head' }, [
        React.createElement('strong', { key: 't' }, '任务'),
        React.createElement('span', { key: 'c', className: 'vc2-muted' }, `${doneCount}/${tasks.length} 完成`),
        React.createElement('div', { key: 'g', style: { flex: 1 } }),
        React.createElement('span', { key: 's', className: 'vc2-muted' }, state ? (state.finished ? '已结束' : state.paused ? '已暂停' : '运行中') : '空闲'),
      ])
      const nowCard = current
        ? React.createElement('div', { key: 'now', className: 'vc2-rt-now' }, [
            React.createElement('div', { key: 'h', className: 'vc2-muted' }, '当前任务'),
            React.createElement('div', { key: 't', className: 't' }, taskTitle(current)),
            React.createElement('div', { key: 'p', className: 'vc2-rt-detail', style: { borderTop: 'none', paddingTop: 4 } }, current.prompt.slice(0, 400)),
          ])
        : null
      const items = tasks.map((t) => {
        const color = STATUS_COLORS[t.status] ?? STATUS_COLORS.pending
        const icon = STATUS_ICON[t.status] || '○'
        const isOpen = open === t.id
        return React.createElement('div', {
          key: t.id, className: `vc2-rt-item ${isOpen ? 'sel' : ''} ${t.status}`, onClick: () => setOpen(isOpen ? null : t.id),
        }, [
          React.createElement('div', { key: 'line', className: 'line' }, [
            React.createElement('span', { key: 'i', style: { color, width: 14, textAlign: 'center' } }, icon),
            React.createElement('span', { key: 't', className: 't' }, `${t.id} · ${taskTitle(t)}`),
            t.attempts > 1 ? React.createElement('span', { key: 'a', className: 'vc2-muted' }, `×${t.attempts}`) : null,
          ]),
          isOpen && React.createElement('div', { key: 'd', className: 'vc2-rt-detail' }, [
            React.createElement('div', { key: 'p' }, t.prompt || '(无提示词)'),
            t.error ? React.createElement('div', { key: 'e', style: { color: '#f08c8c' } }, `错误：${t.error}`) : null,
            t.output ? React.createElement('div', { key: 'o', style: { marginTop: 4 } }, `输出：${t.output.slice(0, 600)}`) : null,
          ]),
        ])
      })
      return React.createElement(PanelBoundary, null, React.createElement('div', { className: 'vc2-rt' }, [
        StyleTag(),
        head,
        error ? React.createElement('div', { key: 'err', className: 'vc2-err' }, error) : null,
        nowCard,
        tasks.length === 0
          ? React.createElement('div', { key: 'empty', className: 'vc2-muted' }, '还没有运行中的流程。在左侧「虚拟公司」面板里选一个流程并运行。')
          : React.createElement('div', { key: 'list', className: 'vc2-rt-list' }, items),
      ]))
    }

    function TasksTabTitle() {
      return React.createElement('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, [
        React.createElement('span', { key: 'i', style: { color: 'var(--dsw-alias-state-business-primary, #4b7bec)' } }, '◆'),
        React.createElement('span', { key: 't' }, '任务'),
      ])
    }

    function TasksGlyph() {
      return React.createElement('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' }, [
        React.createElement('path', { key: 'a', d: 'M2.5 4.2l1.3 1.3 2.2-2.3', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        React.createElement('path', { key: 'b', d: 'M2.5 9.2l1.3 1.3 2.2-2.3', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        React.createElement('path', { key: 'c', d: 'M8 4.5h5.5M8 9.5h5.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
      ])
    }

    // ----------------------------------------------------------- floating
    function FloatingBadge() {
      const { snapshot } = useSnapshot(4000)
      const [pos, setPos] = useState(() => {
        try { return JSON.parse(window.localStorage.getItem('vc2:ball') || 'null') || { right: 18, bottom: 18 } } catch { return { right: 18, bottom: 18 } }
      })
      const drag = useRef(null)
      const onDown = (e) => {
        drag.current = { x: e.clientX, y: e.clientY, right: pos.right, bottom: pos.bottom, moved: false }
        e.currentTarget.setPointerCapture(e.pointerId)
      }
      const onMove = (e) => {
        if (!drag.current) return
        const dx = drag.current.x - e.clientX
        const dy = drag.current.y - e.clientY
        if (Math.abs(dx) + Math.abs(dy) > 4) drag.current.moved = true
        setPos({ right: Math.max(8, Math.min(window.innerWidth - 80, drag.current.right + dx)), bottom: Math.max(8, Math.min(window.innerHeight - 40, drag.current.bottom + dy)) })
      }
      const onUp = (e) => {
        if (drag.current && drag.current.moved) {
          try { window.localStorage.setItem('vc2:ball', JSON.stringify(pos)) } catch {}
        }
        drag.current = null
      }
      const count = snapshot && snapshot.agents ? snapshot.agents : 0
      const running = snapshot && snapshot.running
      return React.createElement('div', {
        className: 'vc2-badge',
        style: { right: pos.right, bottom: pos.bottom },
        onPointerDown: onDown, onPointerMove: onMove, onPointerUp: onUp,
        title: '虚拟公司 v2',
      }, `${count} 个智能体${running ? ' · 运行中' : ''}`)
    }

    // ------------------------------------------------------------- apply
    const inject = ['slots', 'sidebarRightTabs']

    function apply(ctx) {
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        order: 50,
        label: () => '虚拟公司',
      }, VirtualCompanyPanel))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 50,
        label: () => '虚拟公司',
      }, VirtualCompanyIcon))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'virtualcompany-v2.badge',
        order: 1400,
      }, FloatingBadge))
      try {
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          keepMounted: true,
          priority: 'extension',
          title: () => '任务',
          guide: [{
            id: 'open',
            order: 41,
            title: () => '虚拟公司任务',
            description: () => '查看工作流节点（任务）的执行状态',
            icon: TasksGlyph,
          }],
        }), 'virtualcompany-v2: right tab type')
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
        }, TasksTab))
        ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TAB_ID,
        }, TasksTabTitle))
      } catch (error) {
        console.warn('[virtualcompany-v2] right sidebar tab unavailable', error)
      }
    }

    module.exports.inject = inject
    module.exports.apply = apply
    return module.exports
  },
})
