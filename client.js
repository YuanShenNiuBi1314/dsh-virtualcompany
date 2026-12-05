/**
 * Virtual company — browser half.
 *
 * Two contributions:
 *   1. the 「虚拟公司」 entry in the left sidebar panel list and the main page
 *      it opens (company list, org chart, schedule nodes, chat with the lead);
 *   2. a draggable floating ball on shell.overlay that shows the live agent
 *      count and a mini schedule map.
 *
 * All data comes from the Host routes registered by lib/company-api.js.
 */
window.__ModuleLoader__.load({
  id: 'dsh-virtualcompany',
  factory(require) {
    const module = { exports: {} }
    const React = require('react')
    const { useState, useEffect, useRef } = React
    const PANEL_ID = 'virtualcompany'
    const API = '/virtualcompany/api'
    const STORE_SLUG = 'vc:selected'
    const STORE_BALL = 'vc:ball'

    const STATUS_COLORS = {
      done: 'var(--dsw-alias-state-success, #3a9d5d)',
      running: 'var(--dsw-alias-state-business-primary, #4b7bec)',
      blocked: 'var(--dsw-alias-state-warning, #d08b1f)',
      failed: 'var(--dsw-alias-state-danger, #d9534f)',
      pending: 'var(--dsw-alias-label-tertiary, #aaa)',
    }

    async function request(path, options) {
      const init = options ?? {}
      const response = await fetch(`${API}${path}`, {
        cache: 'no-store',
        headers: init.body ? { 'content-type': 'application/json' } : {},
        ...init,
      })
      const payload = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
      if (payload.ok !== true) throw new Error(payload.error ?? `HTTP ${response.status}`)
      return payload
    }

    const PANEL_CSS = `
      .vc-page{text-align:left;align-items:stretch;height:100%;display:flex;flex-direction:column;gap:16px;padding:22px 26px;box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:13px;overflow:hidden;position:relative;background:
        radial-gradient(1200px 420px at 12% -10%, rgba(120,92,255,.10), transparent 60%),
        radial-gradient(900px 380px at 92% -6%, rgba(56,189,248,.09), transparent 62%)}
      .vc-head{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
      .vc-title{font-size:19px;font-weight:650;letter-spacing:.2px;margin-right:auto;display:flex;align-items:center;gap:10px}
      .vc-title::before{content:"";width:9px;height:9px;border-radius:50%;background:linear-gradient(135deg,#7c5cff,#38bdf8);box-shadow:0 0 14px rgba(124,92,255,.55)}
      .vc-select{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:color-mix(in srgb, var(--dsw-alias-bg-base) 82%, transparent);color:inherit;padding:6px 10px;font:inherit;max-width:360px;backdrop-filter:blur(8px)}
      .vc-tabs{display:flex;gap:4px;padding:4px;border-radius:12px;background:color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent);border:1px solid var(--dsw-alias-border-l1);align-self:flex-start}
      .vc-tab{border:none;background:transparent;color:var(--dsw-alias-label-secondary);padding:6px 13px;border-radius:9px;cursor:pointer;font:inherit;font-size:12.5px;transition:all .18s ease}
      .vc-tab:hover{color:var(--dsw-alias-label-primary)}
      .vc-tab[aria-selected=true]{background:linear-gradient(180deg, rgba(124,92,255,.20), rgba(124,92,255,.10));color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:inset 0 0 0 1px rgba(124,92,255,.35)}
      .vc-body{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:12px;padding-right:2px}
      .vc-card{border:1px solid var(--dsw-alias-border-l1);border-radius:14px;padding:14px 16px;display:flex;flex-direction:column;gap:8px;background:color-mix(in srgb, var(--dsw-alias-bg-base) 72%, transparent);backdrop-filter:blur(10px);box-shadow:0 1px 0 rgba(255,255,255,.03) inset}
      .vc-card.flat{padding:12px 14px;border-radius:12px}
      .vc-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
      .vc-muted{color:var(--dsw-alias-label-tertiary);font-size:12px}
      .vc-chip{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:2px 9px;font-size:11px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}
      .vc-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:none}
      .vc-input,.vc-textarea{border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:color-mix(in srgb, var(--dsw-alias-bg-base) 85%, transparent);color:inherit;padding:6px 9px;font:inherit}
      .vc-input.small{width:120px}
      .vc-btn{border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:color-mix(in srgb, var(--dsw-alias-bg-base) 80%, transparent);color:inherit;padding:5px 11px;cursor:pointer;font:inherit;font-size:12.5px;transition:all .15s ease}
      .vc-btn:hover{border-color:rgba(124,92,255,.45);transform:translateY(-1px)}
      .vc-btn.primary{background:linear-gradient(135deg,#6d5cff,#3aa0ff);border-color:transparent;color:#fff;box-shadow:0 6px 18px rgba(93,110,255,.28)}
      .vc-btn.ghost{background:transparent}
      .vc-btn.danger{color:#ef6b6b;border-color:rgba(239,107,107,.35)}
      .vc-btn:disabled{opacity:.45;cursor:default;transform:none}
      .vc-hero{display:flex;align-items:flex-start;gap:14px;flex-wrap:wrap;text-align:left}
      .vc-hero-name{text-align:left}
      .vc-hero-sub{text-align:left;color:var(--dsw-alias-label-tertiary)}

      .vc-hero-name{font-size:15px;font-weight:600}
      .vc-hero-sub{color:var(--dsw-alias-label-tertiary);font-size:12px}
      .vc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
      .vc-metric{border:1px solid var(--dsw-alias-border-l1);border-radius:14px;padding:12px 14px;display:flex;flex-direction:column;gap:2px;background:color-mix(in srgb, var(--dsw-alias-bg-base) 70%, transparent)}
      .vc-metric-label{font-size:11px;letter-spacing:.4px;text-transform:uppercase;color:var(--dsw-alias-label-tertiary)}
      .vc-metric-value{font-size:26px;font-weight:650;font-variant-numeric:tabular-nums;line-height:1.15;background:linear-gradient(135deg,var(--dsw-alias-label-primary),rgba(124,92,255,.85));-webkit-background-clip:text;background-clip:text;color:transparent}
      .vc-metric-value.plain{background:none;color:var(--dsw-alias-label-primary)}
      .vc-metric-foot{font-size:11px;color:var(--dsw-alias-label-tertiary)}
      .vc-quota{-webkit-appearance:none;appearance:none;height:6px;border-radius:999px;background:color-mix(in srgb, var(--dsw-alias-border-l1) 70%, transparent);overflow:hidden;position:relative}
      .vc-quota>i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#7c5cff,#38bdf8)}
      .vc-order{display:flex;align-items:center;gap:10px;padding:9px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:color-mix(in srgb, var(--dsw-alias-bg-base) 62%, transparent)}
      .vc-order:hover{border-color:rgba(124,92,255,.35)}
      .vc-order-id{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;color:var(--dsw-alias-label-tertiary);width:46px;flex:none}
      .vc-order-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .vc-order-meta{display:flex;align-items:center;gap:6px;flex:none;flex-wrap:wrap;justify-content:flex-end}
      .vc-order-note{font-size:11px;border-radius:6px;padding:1px 7px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap}
      .vc-pill{font-size:10.5px;padding:1px 8px;border-radius:999px;border:1px solid;letter-spacing:.2px}
      .vc-chat{display:flex;flex-direction:column;gap:10px;height:100%;min-height:280px}
      .vc-msg{max-width:76%;border-radius:14px;padding:9px 12px;white-space:pre-wrap;line-height:1.6}
      .vc-msg.user{align-self:flex-end;background:linear-gradient(135deg,rgba(124,92,255,.22),rgba(56,189,248,.14));border:1px solid rgba(124,92,255,.28)}
      .vc-msg.lead{align-self:flex-start;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb, var(--dsw-alias-bg-base) 72%, transparent)}
      .vc-msg .vc-muted{margin-top:4px}
      .vc-composer{display:flex;gap:8px;align-items:flex-end}
      .vc-composer textarea{flex:1;min-height:56px;resize:vertical}
      .vc-blocks{display:flex;flex-direction:column;gap:8px}
      .vc-block{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:9px 12px}
      .vc-tasks{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}
      .vc-task{font-size:11px;border-radius:6px;padding:1px 6px;border:1px solid var(--dsw-alias-border-l1);display:inline-flex;align-items:center;gap:4px}
      .vc-err{color:#ef6b6b}
      .vc-ball{position:absolute;z-index:60;pointer-events:auto;user-select:none;touch-action:none}
      .vc-ball-core{width:46px;height:46px;border-radius:50%;display:flex;align-items:center;justify-content:center;gap:2px;cursor:grab;box-shadow:0 6px 22px rgba(0,0,0,.35), 0 0 0 1px rgba(124,92,255,.35);background:linear-gradient(145deg, rgba(124,92,255,.22), rgba(20,20,24,.92));color:#fff;font-weight:600;backdrop-filter:blur(8px)}
      .vc-ball-core:active{cursor:grabbing}
      .vc-ball-panel{margin-top:8px;width:250px;border-radius:14px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb, var(--dsw-alias-bg-elevated,#1f1f23) 88%, transparent);box-shadow:0 14px 40px rgba(0,0,0,.42);padding:12px;display:flex;flex-direction:column;gap:8px;backdrop-filter:blur(14px)}
      .vc-ball-row{display:flex;justify-content:space-between;gap:8px;font-size:12px}
      .vc-mini{display:flex;flex-direction:column;gap:3px;max-height:160px;overflow:auto}
      .vc-mini-block{display:flex;gap:3px;align-items:center;font-size:11px}
      .vc-mini-tasks{display:flex;gap:2px;flex-wrap:wrap}
      .vc-live{display:flex;gap:12px;align-items:flex-start;min-height:0;width:100%}
      .vc-live-list{display:flex;flex-direction:column;gap:5px;width:250px;flex:none;max-height:100%;overflow:auto}
      .vc-live-item{display:flex;gap:6px;align-items:center;border:1px solid var(--dsw-alias-border-l1);background:transparent;border-radius:10px;padding:6px 9px;font:inherit;font-size:12px;color:inherit;cursor:pointer;text-align:left}
      .vc-live-item-on{background:rgba(124,92,255,.14);border-color:rgba(124,92,255,.4);font-weight:600}
      .vc-live-id{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-tertiary)}
      .vc-live-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .vc-live-detail{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}
      .vc-sub{font-weight:600;margin-top:6px;font-size:12px}
      .vc-live-notes{display:flex;flex-direction:column;gap:4px;max-height:230px;overflow:auto;font-size:12px}
      .vc-live-note{line-height:1.55;border-left:2px solid rgba(124,92,255,.45);padding-left:8px}
      .vc-live-artifact{max-height:300px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:11px;line-height:1.5;background:color-mix(in srgb, var(--dsw-alias-bg-base) 80%, transparent);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:9px;margin:0}
      `

    function injectStyles() {
      const id = 'dsh-virtualcompany-client-style'
      if (document.getElementById(id) !== null) return
      const style = document.createElement('style')
      style.id = id
      style.textContent = PANEL_CSS
      document.head.appendChild(style)
    }

    /** Panels render inside the host shadow root, so the sheet must also live in the tree. */
    function StyleTag() {
      return React.createElement('style', { key: 'vc-css' }, PANEL_CSS)
    }

    function Empty({ text }) {
      return React.createElement('div', { className: 'vc-muted', style: { padding: '18px 4px' } }, text)
    }

    function StatusDot({ status }) {
      return React.createElement('span', {
        className: 'vc-dot',
        style: { background: STATUS_COLORS[status] ?? STATUS_COLORS.pending },
        title: status,
      })
    }

    function EmployeeCard({ employee, onSave, onRemove, busy }) {
      const [name, setName] = useState(employee.name)
      const [section, setSection] = useState(employee.section)
      const [duty, setDuty] = useState(employee.duty ?? '')
      const [provider, setProvider] = useState(employee.model?.provider ?? 'deepseek')
      const [model, setModel] = useState(employee.model?.model ?? 'deepseek-chat')
      const [visible, setVisible] = useState(employee.domainVisible === true)
      const dirty = name !== employee.name || section !== employee.section || duty !== (employee.duty ?? '')
        || provider !== employee.model?.provider || model !== employee.model?.model
      return React.createElement('div', { className: 'vc-card' }, [
        React.createElement('div', { className: 'vc-row', key: 'head' }, [
          React.createElement('input', {
            key: 'name', className: 'vc-input small', value: name, disabled: busy,
            onChange: (event) => setName(event.target.value),
          }),
          React.createElement('input', {
            key: 'section', className: 'vc-input small', value: section, disabled: busy,
            onChange: (event) => setSection(event.target.value),
          }),
          React.createElement('span', { key: 'kind', className: 'vc-chip' }, '常驻'),
          React.createElement('label', { key: 'dom', className: 'vc-muted', title: '同领域子代理是否互相可见命令' }, [
            React.createElement('input', {
              key: 'cb', type: 'checkbox', checked: visible, disabled: busy,
              onChange: (event) => setVisible(event.target.checked),
            }),
            ' 同领域可见',
          ]),
          React.createElement('span', { key: 'spacer', style: { flex: 1 } }),
          React.createElement('button', {
            key: 'save', className: 'vc-btn primary', disabled: busy || !dirty,
            onClick: () => onSave(employee.id, { name, section, duty, model: { provider, model }, domainVisible: visible }),
          }, '保存'),
          React.createElement('button', {
            key: 'rm', className: 'vc-btn danger', disabled: busy,
            onClick: () => onRemove(employee.id),
          }, '删除'),
        ]),
        React.createElement('div', { className: 'vc-row', key: 'model' }, [
          React.createElement('span', { className: 'vc-muted' }, '模型'),
          React.createElement('input', {
            className: 'vc-input small', value: provider, disabled: busy,
            onChange: (event) => setProvider(event.target.value),
          }),
          React.createElement('input', {
            className: 'vc-input small', value: model, disabled: busy,
            onChange: (event) => setModel(event.target.value),
          }),
          React.createElement('span', { className: 'vc-muted' }, `记忆 ${(employee.memory?.length ?? 0)} 条`),
        ]),
        React.createElement('input', {
          key: 'duty', className: 'vc-input', value: duty, disabled: busy, placeholder: '职责说明',
          onChange: (event) => setDuty(event.target.value),
        }),
      ])
    }

    function OrgTab({ detail, onRoster }) {
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [adding, setAdding] = useState(false)
      const [form, setForm] = useState({ name: '', section: '情报', role: 'researcher', provider: 'deepseek', model: 'deepseek-chat' })
      const company = detail.company
      const roster = company.roster
      const run = async (action, employee, extra) => {
        setBusy(true)
        setError('')
        try {
          await onRoster({ slug: company.slug, action, employee, ...(extra ?? {}) })
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy(false)
        }
      }
      const add = async () => {
        if (form.name.trim() === '') return
        await run('add', {
          name: form.name.trim(), section: form.section.trim() || '情报', role: form.role,
          provider: form.provider.trim() || 'deepseek', model: form.model.trim() || 'deepseek-chat',
        })
        setAdding(false)
        setForm({ name: '', section: '情报', role: 'researcher', provider: 'deepseek', model: 'deepseek-chat' })
      }
      return React.createElement('div', { className: 'vc-body' }, [
        React.createElement('div', { className: 'vc-row', key: 'tools' }, [
          React.createElement('strong', { key: 't' }, `常驻员工 ${roster.residents.length}`),
          React.createElement('span', { key: 'spacer', style: { flex: 1 } }),
          React.createElement('button', { key: 'add', className: 'vc-btn', onClick: () => setAdding((value) => !value), disabled: busy }, adding ? '取消' : '＋ 新增常驻'),
        ]),
        error !== '' && React.createElement('div', { key: 'err', className: 'vc-err' }, error),
        adding && React.createElement('div', { className: 'vc-card', key: 'form' }, [
          React.createElement('div', { className: 'vc-row', key: 'r' }, [
            React.createElement('input', { key: 'n', className: 'vc-input small', placeholder: '名字', value: form.name, onChange: (event) => setForm({ ...form, name: event.target.value }) }),
            React.createElement('input', { key: 's', className: 'vc-input small', placeholder: '板块', value: form.section, onChange: (event) => setForm({ ...form, section: event.target.value }) }),
            React.createElement('input', { key: 'r', className: 'vc-input small', placeholder: '角色', value: form.role, onChange: (event) => setForm({ ...form, role: event.target.value }) }),
            React.createElement('input', { key: 'p', className: 'vc-input small', placeholder: 'provider', value: form.provider, onChange: (event) => setForm({ ...form, provider: event.target.value }) }),
            React.createElement('input', { key: 'm', className: 'vc-input small', placeholder: 'model', value: form.model, onChange: (event) => setForm({ ...form, model: event.target.value }) }),
            React.createElement('button', { key: 'ok', className: 'vc-btn primary', onClick: add, disabled: busy }, '添加'),
          ]),
        ]),
        ...roster.residents.map((employee) => React.createElement(EmployeeCard, {
          key: employee.id,
          employee,
          busy,
          onSave: (id, patch) => run('update', { id, ...patch }),
          onRemove: (id) => run('remove', { id }),
        })),
        React.createElement('div', { className: 'vc-muted', key: 'temp-title', style: { marginTop: 6 } },
          `临时工 ${roster.temps.length}：按任务随用随建、无长期记忆、结束即释放。`),
        React.createElement('div', { className: 'vc-row', key: 'temps' },
          roster.temps.length === 0
            ? React.createElement('span', { className: 'vc-muted' }, '当前没有临时工。')
            : roster.temps.slice(0, 16).map((worker) => React.createElement('span', { key: worker.id, className: 'vc-chip' }, [
              React.createElement(StatusDot, { key: 'd', status: worker.status }),
              `${worker.id} ${worker.role}`,
            ]))),
        roster.temps.length > 16 && React.createElement('div', { className: 'vc-muted', key: 'more' }, `…共 ${roster.temps.length} 个`),
        React.createElement('label', { className: 'vc-muted', key: 'dom', style: { marginTop: 6 } }, [
          React.createElement('input', {
            key: 'cb', type: 'checkbox', checked: roster.domainVisible, disabled: busy,
            onChange: (event) => run('company', null, { domainVisible: event.target.checked }),
          }),
          ' 公司级「同领域可见」：开启后同一领域的智能体可以看到彼此正在执行的命令与状态（默认关闭）',
        ]),
      ])
    }

    function ScheduleTab({ detail }) {
      const nodes = detail.company.nodes
      if (nodes.length === 0) return React.createElement(Empty, { text: '还没有排班表。先用 /virtualcompany 运行 virtualcompany_schedule。' })
      return React.createElement('div', { className: 'vc-body' }, [
        React.createElement('div', { className: 'vc-muted', key: 'hint' }, '节点视图：分块 → 任务，颜色表示任务状态。'),
        React.createElement('div', { className: 'vc-blocks', key: 'blocks' }, nodes.map((node) => React.createElement('div', { key: node.block, className: 'vc-block' }, [
          React.createElement('div', { key: 'title', className: 'vc-row' }, [
            React.createElement('strong', { key: 'id' }, node.block),
            React.createElement('span', { key: 't' }, node.title),
            React.createElement('span', { key: 's', style: { flex: 1 } }),
            React.createElement('span', { key: 'c', className: 'vc-muted' },
              `${node.tasks.filter((task) => task.status === 'done').length}/${node.tasks.length} 完成`),
          ]),
          React.createElement('div', { key: 'tasks', className: 'vc-tasks' }, node.tasks.map((task) => React.createElement('span', {
            key: task.id,
            className: 'vc-task',
            title: `${task.id} ${task.title}｜${task.provider ?? '?'}/${task.model ?? '?'}${task.dependsOn.length > 0 ? `｜依赖 ${task.dependsOn.join(',')}` : ''}`,
          }, [
            React.createElement(StatusDot, { key: 'd', status: task.status }),
            task.id,
            task.title.slice(0, 14),
          ]))),
        ]))),
      ])
    }

    function ChatTab({ detail, onChat }) {
      const [text, setText] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const listRef = useRef(null)
      const messages = detail.company.chat
      useEffect(() => {
        const element = listRef.current
        if (element !== null) element.scrollTop = element.scrollHeight
      }, [messages.length])
      const send = async () => {
        const value = text.trim()
        if (value === '' || busy) return
        setBusy(true)
        setError('')
        try {
          await onChat(value)
          setText('')
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy(false)
        }
      }
      return React.createElement('div', { className: 'vc-body' }, [
        React.createElement('div', { key: 'list', ref: listRef, className: 'vc-chat', style: { overflow: 'auto', maxHeight: '100%' } },
          messages.length === 0
            ? React.createElement(Empty, { text: '还没有对话。你可以直接要求负责人改进公司架构，例如「把评审员拆成评审 + 安全两个常驻」。' })
            : messages.map((message) => React.createElement('div', {
              key: message.id,
              className: `vc-msg ${message.role === 'user' ? 'user' : 'lead'}`,
            }, [
              React.createElement('div', { key: 'text' }, message.text),
              React.createElement('div', { key: 'meta', className: 'vc-muted' },
                `${message.role === 'user' ? '你' : '负责人'} · ${new Date(message.at).toLocaleString()}${message.offline ? ' · 离线摘要' : ''}`),
            ]))),
        error !== '' && React.createElement('div', { key: 'err', className: 'vc-err' }, error),
        React.createElement('div', { key: 'composer', className: 'vc-composer' }, [
          React.createElement('textarea', {
            key: 'input', className: 'vc-textarea', value: text, placeholder: '和负责人讨论公司架构、排班或进度…',
            onChange: (event) => setText(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault()
                void send()
              }
            },
          }),
          React.createElement('button', { key: 'send', className: 'vc-btn primary', disabled: busy || text.trim() === '', onClick: send }, busy ? '…' : '发送'),
        ]),
      ])
    }

    function LiveTab({ slug }) {
      const [live, setLive] = useState(null)
      const [error, setError] = useState('')
      const [selected, setSelected] = useState('')
      const [tick, setTick] = useState(0)

      useEffect(() => {
        let stopped = false
        let timer = null
        const pull = async () => {
          try {
            const payload = await request(`/live?slug=${encodeURIComponent(slug)}`)
            if (stopped) return
            setLive(payload.live)
            setError('')
          } catch (failure) {
            if (stopped) return
            setError(failure.message)
          }
        }
        void pull()
        timer = setInterval(() => { setTick((value) => value + 1); void pull() }, 2500)
        return () => { stopped = true; if (timer !== null) clearInterval(timer) }
      }, [slug])

      useEffect(() => {
        if (live === null || live.tasks.length === 0) return
        const exists = live.tasks.some((task) => task.id === selected)
        if (!exists) setSelected(live.tasks[0].id)
      }, [live === null ? '' : live.at])

      if (error !== '') return React.createElement('div', { className: 'vc-body' }, [
        React.createElement('div', { key: 'e', className: 'vc-err' }, error),
        React.createElement('div', { key: 'h', className: 'vc-muted' }, '看不到实时数据。检查插件是否已加载，或先运行一次 virtualcompany_run。'),
      ])
      if (live === null) return React.createElement('div', { className: 'vc-muted' }, '正在读取实时状态…')

      const summary = live.summary
      const current = live.tasks.find((task) => task.id === selected) ?? null
      const clock = (iso) => {
        if (!iso) return '—'
        const at = new Date(iso)
        return Number.isNaN(at.getTime()) ? '—' : at.toLocaleTimeString('zh-CN', { hour12: false })
      }
      const human = (ms) => {
        if (ms === null || ms === undefined) return '—'
        const seconds = Math.round(ms / 1000)
        if (seconds < 60) return `${seconds}s`
        const minutes = Math.floor(seconds / 60)
        if (minutes < 60) return `${minutes}m ${seconds % 60}s`
        return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
      }
      const head = React.createElement('div', { className: 'vc-row', key: 'sum' }, [
        React.createElement('strong', { key: 'a' }, `活跃 ${summary.liveAgents}`),
        React.createElement('span', { key: 'b', className: 'vc-muted' }, `已完成 ${summary.done}/${summary.total} · 阻塞 ${summary.blocked} · 待执行 ${summary.pending}`),
        React.createElement('span', { key: 'c', style: { flex: 1 } }),
        React.createElement('span', { key: 'd', className: 'vc-muted' }, `每 2.5s 刷新 · ${clock(live.at)}`),
      ])
      const hint = React.createElement('div', { className: 'vc-muted', key: 'hint' },
        '子智能体静默开发：这里显示它写下的进度事件、以及它正在生成的产物，通常没有对话式输出。')
      const listStyle = { display: 'flex', flexDirection: 'column', gap: '4px', width: '260px', flex: 'none', maxHeight: '100%', overflow: 'auto' }
      const itemStyle = { display: 'flex', alignItems: 'center', gap: '6px', border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent', borderRadius: '8px', padding: '5px 8px', font: 'inherit', fontSize: '12px', color: 'inherit', cursor: 'pointer', textAlign: 'left', width: '100%' }
      const detailStyle = { display: 'flex', flexDirection: 'column', gap: '6px', flex: '1', minWidth: '0' }
      const list = React.createElement('div', { className: 'vc-live-list', style: listStyle, key: 'list' }, live.tasks.map((task) => React.createElement('button', {
        key: task.id,
        className: task.id === selected ? 'vc-live-item vc-live-item-on' : 'vc-live-item',
        style: task.id === selected ? { ...itemStyle, background: 'var(--dsw-alias-interactive-bg-hover)', fontWeight: 600 } : itemStyle,
        onClick: () => setSelected(task.id),
        title: `${task.id} ${task.title}`,
      }, [
        React.createElement(StatusDot, { key: 'd', status: task.status }),
        React.createElement('span', { key: 'i', className: 'vc-live-id' }, task.id),
        React.createElement('span', { key: 't', className: 'vc-live-title' }, task.title),
        React.createElement('span', { key: 'm', className: 'vc-muted' },
          task.status === 'running' ? human(task.elapsedMs) : (task.model ?? '')),
      ])))
      let detail = React.createElement('div', { key: 'none', className: 'vc-muted' }, '还没有可看的任务。先运行一次 virtualcompany_run。')
      if (current !== null) {
        const rows = [
          React.createElement('div', { key: 't', className: 'vc-row' }, [
            React.createElement('strong', { key: 'i' }, `${current.id} ${current.title}`),
            React.createElement('span', { key: 's', style: { flex: 1 } }),
            React.createElement('span', { key: 'st', className: 'vc-muted' }, current.status),
          ]),
          React.createElement('div', { key: 'm', className: 'vc-muted' },
            `${current.block} ${current.blockTitle} · ${current.role} · ${current.provider ?? '?'}/${current.model ?? '?'} · 已运行 ${human(current.elapsedMs)} · 最后动静 ${clock(current.heartbeatAt)}`),
          current.workspace !== null && React.createElement('div', { key: 'w', className: 'vc-muted' }, `工作区 ${current.workspace}`),
          current.name !== null && React.createElement('div', { key: 'n', className: 'vc-muted' }, `子智能体 ${current.name}${current.childId ? ` · ${String(current.childId).slice(0, 8)}` : ''}`),
          React.createElement('div', { key: 'nh', className: 'vc-sub' }, '进度事件'),
          current.notes.length === 0
            ? React.createElement('div', { key: 'n0', className: 'vc-muted' }, '还没有事件。子智能体刚启动时通常要等十几秒才会写入第一条进度。')
            : React.createElement('div', { key: 'nl', className: 'vc-live-notes' }, current.notes.slice(-14).map((note, index) => React.createElement('div', {
              key: `${note.at}-${index}`, className: 'vc-live-note',
            }, [React.createElement('span', { key: 'a', className: 'vc-muted' }, `${clock(note.at)} · ${note.source} · ${note.event} `), note.note]))),
        ]
        if (current.summary !== null && current.summary !== '') {
          rows.push(React.createElement('div', { key: 'sm', className: 'vc-sub' }, '结论'))
          rows.push(React.createElement('div', { key: 'smv' }, current.summary))
        }
        rows.push(React.createElement('div', { key: 'ah', className: 'vc-sub' }, '正在生成 / 已生成的产物'))
        const artifact = current.artifact ?? current.mergedArtifact
        rows.push(artifact === null
          ? React.createElement('div', { key: 'a0', className: 'vc-muted' }, '还没有产物文件。')
          : React.createElement('pre', { key: 'ap', className: 'vc-live-artifact' },
            `${artifact.path}\n${artifact.updatedAt} · ${artifact.bytes} 字节${artifact.truncated ? '（只显示前 4000 字）' : ''}\n\n${artifact.text}`))
        detail = React.createElement('div', { className: 'vc-live-detail', style: detailStyle, key: 'd' }, rows)
      }
      return React.createElement('div', { className: 'vc-body' }, [
        head,
        hint,
        React.createElement('div', { key: 'split', className: 'vc-live', style: { display: 'flex', gap: '12px', alignItems: 'flex-start', width: '100%', minHeight: 0 } }, [list, detail]),
      ])
    }

    const PRIORITY_LABEL = (value) => value > 0 ? `P${value}` : (value < 0 ? `P${value}` : 'P0')

    function Metric({ label, value, foot, plain }) {
      return React.createElement('div', { className: 'vc-metric' }, [
        React.createElement('div', { key: 'l', className: 'vc-metric-label' }, label),
        React.createElement('div', { key: 'v', className: 'vc-metric-value' + (plain ? ' plain' : '') }, String(value)),
        foot !== undefined && React.createElement('div', { key: 'f', className: 'vc-metric-foot' }, foot),
      ])
    }

    function OverviewTab({ detail, slug, onBudget }) {
      const [orders, setOrders] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const progress = detail.company.progress ?? { done: 0, running: 0, pending: 0, blocked: 0, failed: 0, tasks: 0, blocks: 0, phase: '-', }
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const payload = await request(`/orders?slug=${encodeURIComponent(slug)}`)
            if (alive) setOrders(payload)
          } catch { /* keep last snapshot */ }
        }
        void tick()
        const timer = setInterval(tick, 4000)
        return () => { alive = false; clearInterval(timer) }
      }, [slug])
      const budget = orders?.budget ?? null
      const picks = orders?.rows?.filter((row) => row.status !== 'done')?.slice(0, 7) ?? []
      const ratio = budget && budget.weeklyCny > 0 ? Math.min(1, budget.spentCny / budget.weeklyCny) : 0
      const saveBudget = async () => {
        const value = Number(draft)
        if (!Number.isFinite(value) || value < 0) return
        setBusy(true)
        try { await onBudget(value); setDraft(null) } finally { setBusy(false) }
      }
      return React.createElement('div', { className: 'vc-body' }, [
        React.createElement('div', { key: 'hero', className: 'vc-hero vc-card flat' }, [
          React.createElement('div', { key: 'n', style: { flex: 1, minWidth: 200 } }, [
            React.createElement('div', { key: 't', className: 'vc-hero-name' }, detail.company.title),
            React.createElement('div', { key: 's', className: 'vc-hero-sub' },
              `${detail.company.slug} · 阶段 ${progress.phase} · ${progress.blocks} 个分块`),
          ]),
          React.createElement('span', { key: 'p', className: 'vc-pill', style: { borderColor: 'rgba(124,92,255,.45)', color: '#b9a8ff' } }, progress.phase),
        ]),
        React.createElement('div', { key: 'grid', className: 'vc-grid' }, [
          React.createElement(Metric, { key: 'a', label: '完成', value: progress.done, foot: `共 ${progress.tasks} 个任务` }),
          React.createElement(Metric, { key: 'b', label: '进行中', value: progress.running, foot: '正在跑的子智能体' }),
          React.createElement(Metric, { key: 'c', label: '待执行', value: progress.pending, foot: '按配额排队' }),
          React.createElement(Metric, { key: 'd', label: '阻塞', value: progress.blocked, foot: progress.failed > 0 ? `失败 ${progress.failed}` : '无失败' }),
        ]),
        React.createElement('div', { key: 'quota', className: 'vc-card' }, [
          React.createElement('div', { key: 'h', className: 'vc-row' }, [
            React.createElement('div', { key: 'l', style: { flex: 1, fontWeight: 600 } }, '本周配额'),
            budget !== null && React.createElement('span', { key: 'v', className: 'vc-muted' }, `¥${budget.spentCny} / ¥${budget.weeklyCny}`),
            React.createElement('input', {
              key: 'i', className: 'vc-input small', type: 'number', min: 0, step: 1,
              placeholder: budget ? String(budget.weeklyCny) : '6',
              value: draft === null ? '' : draft,
              onChange: (event) => setDraft(event.target.value),
            }),
            React.createElement('button', {
              key: 'b', className: 'vc-btn primary', disabled: busy || draft === null || draft === '',
              onClick: () => { void saveBudget() },
            }, '设为本周预算'),
          ]),
          React.createElement('div', { key: 'bar', className: 'vc-quota' }, React.createElement('i', { style: { width: `${Math.round(ratio * 100)}%` } })),
          React.createElement('div', { key: 'f', className: 'vc-muted' },
            budget === null ? '读取中…' : `剩余 ¥${budget.remainingCny} · 单任务均价 ¥${orders?.unitCny ?? '-'} · 逾期 ${orders?.overdue ?? 0} · 周一起算`),
        ]),
        React.createElement('div', { key: 'orders', className: 'vc-card' }, [
          React.createElement('div', { key: 'h', className: 'vc-row' }, [
            React.createElement('div', { key: 'l', style: { flex: 1, fontWeight: 600 } }, '任务执行顺序'),
            React.createElement('span', { key: 'r', className: 'vc-muted' }, '截止 → 优先级 → 权重'),
          ]),
          picks.length === 0
            ? React.createElement('div', { key: 'e', className: 'vc-muted' }, '没有待办任务')
            : picks.map((row) => React.createElement('div', { key: row.id, className: 'vc-order' }, [
              React.createElement('span', { key: 'i', className: 'vc-order-id' }, row.id),
              React.createElement('span', { key: 't', className: 'vc-order-title' }, row.title),
              React.createElement('div', { key: 'm', className: 'vc-order-meta' }, [
                React.createElement('span', { key: 'p', className: 'vc-pill', style: { borderColor: 'rgba(124,92,255,.4)', color: '#b9a8ff' } }, PRIORITY_LABEL(row.priority ?? 0)),
                row.dueAt !== null && React.createElement('span', { key: 'd', className: 'vc-muted' }, row.dueAt.slice(0, 10)),
                React.createElement('span', { key: 's', className: 'vc-muted' }, row.status),
              ]),
            ])),
        ]),
      ])
    }

    function OrdersTab({ slug, onOps }) {
      const [rows, setRows] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const load = async () => {
        try {
          const payload = await request(`/orders?slug=${encodeURIComponent(slug)}`)
          setRows(payload.orders)
        } catch { /* ignore */ }
      }
      React.useEffect(() => { void load() }, [slug])
      const act = async (taskId, action, value) => {
        setBusy(`${taskId}:${action}`)
        try {
          await onOps({ slug, taskId, action, value })
          await load()
        } finally {
          setBusy('')
        }
      }
      const list = rows?.rows ?? []
      return React.createElement('div', { className: 'vc-body' }, [
        React.createElement('div', { key: 'h', className: 'vc-row' }, [
          React.createElement('div', { key: 'l', style: { flex: 1, fontWeight: 600 } }, `订单 ${list.length}`),
          React.createElement('span', { key: 's', className: 'vc-muted' }, `本周剩余 ¥${rows?.budget?.remainingCny ?? '-'}`),
          React.createElement('button', { key: 'r', className: 'vc-btn ghost', onClick: () => { void load() } }, '刷新'),
        ]),
        ...list.map((row) => React.createElement('div', { key: row.id, className: 'vc-order' }, [
          React.createElement('span', { key: 'i', className: 'vc-order-id' }, row.id),
          React.createElement('span', { key: 't', className: 'vc-order-title', title: row.title },
            `${row.paused ? '⏸ ' : ''}${row.title}`),
          React.createElement('div', { key: 'm', className: 'vc-order-meta' }, [
            React.createElement('span', { key: 's', className: 'vc-pill', style: {
              borderColor: (STATUS_COLORS[row.status] ?? '#888') + '66', color: STATUS_COLORS[row.status] ?? '#888',
            } }, row.status),
            React.createElement('span', { key: 'p', className: 'vc-muted' }, PRIORITY_LABEL(row.priority ?? 0)),
            row.dueAt !== null && React.createElement('span', { key: 'd', className: 'vc-muted' }, row.dueAt.slice(0, 10)),
            React.createElement('span', { key: 'r', className: 'vc-muted' }, row.role ?? '-'),
          ]),
          React.createElement('div', { key: 'ops', className: 'vc-order-meta' }, [
            React.createElement('button', { key: 'up', className: 'vc-btn ghost', title: '提高优先级', disabled: busy !== '',
              onClick: () => { void act(row.id, 'prioritize') } }, '↑'),
            React.createElement('button', { key: 'down', className: 'vc-btn ghost', title: '降低优先级', disabled: busy !== '',
              onClick: () => { void act(row.id, 'deprioritize') } }, '↓'),
            React.createElement('button', { key: 'pause', className: 'vc-btn ghost', disabled: busy !== '' || row.status === 'running',
              onClick: () => { void act(row.id, row.paused ? 'resume' : 'pause') } }, row.paused ? '恢复' : '暂停'),
            React.createElement('button', { key: 'retry', className: 'vc-btn ghost', disabled: busy !== '' || row.status === 'running',
              onClick: () => { void act(row.id, 'retry') } }, '重试'),
            React.createElement('button', { key: 'due', className: 'vc-btn ghost', disabled: busy !== '', title: '设置截止时间',
              onClick: () => {
                const value = window.prompt(`给 ${row.id} 设置截止时间（ISO，例如 2026-12-20）`, row.dueAt ?? '')
                if (value === null || value.trim() === '') return
                const when = value.trim().length === 10 ? `${value.trim()}T23:59:00` : value.trim()
                void act(row.id, 'due', when)
              } }, '截止'),
          ]),
        ])),
      ])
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
        console.error('[virtualcompany] panel render failed', error)
      }

      render() {
        if (this.state.error !== '') {
          return React.createElement('pre', { className: 'vc-err', style: { whiteSpace: 'pre-wrap', fontSize: 11 } }, this.state.error)
        }
        return this.props.children
      }
    }

    function VirtualCompanyPanel() {
      const [companies, setCompanies] = useState([])
      const [slug, setSlug] = useState(() => localStorage.getItem(STORE_SLUG) ?? '')
      const [detail, setDetail] = useState(null)
      const [tab, setTab] = useState('overview')
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(true)

      const loadCompanies = async () => {
        try {
          const payload = await request('/companies')
          setCompanies(payload.companies)
          if (payload.companies.length > 0) {
            setSlug((current) => {
              const exists = payload.companies.some((company) => company.slug === current)
              return exists ? current : payload.companies[0].slug
            })
          }
        } catch (failure) {
          setError(failure.message)
        } finally {
          setLoading(false)
        }
      }
      const loadDetail = async (target) => {
        try {
          const payload = await request(`/company?slug=${encodeURIComponent(target)}`)
          setDetail(payload)
        } catch (failure) {
          setError(failure.message)
        }
      }
      useEffect(() => { void loadCompanies() }, [])
      useEffect(() => {
        if (slug === '') return
        localStorage.setItem(STORE_SLUG, slug)
        void loadDetail(slug)
      }, [slug])

      const applyRoster = async (body) => {
        await request('/roster', { method: 'POST', body: JSON.stringify(body) })
        await loadDetail(body.slug)
      }
      const setBudget = async (weeklyCny) => {
        await request('/budget', { method: 'POST', body: JSON.stringify({ slug, weeklyCny }) })
        await loadDetail(slug)
      }
      const runOps = async (body) => {
        await request('/ops', { method: 'POST', body: JSON.stringify(body) })
        await loadDetail(slug)
      }
      const sendChat = async (message) => {
        const payload = await request('/chat', { method: 'POST', body: JSON.stringify({ slug, message }) })
        setDetail((current) => current === null ? current : {
          ...current,
          company: { ...current.company, chat: [...current.company.chat, ...payload.messages] },
        })
      }

      const head = React.createElement('div', { className: 'vc-head', key: 'head' }, [
        React.createElement('span', { className: 'vc-title', key: 'title' }, '虚拟公司'),
        companies.length > 0 && React.createElement('select', {
          key: 'select', className: 'vc-select', value: slug, onChange: (event) => setSlug(event.target.value),
        }, companies.map((company) => React.createElement('option', { key: company.slug, value: company.slug },
          `${company.title} · ${company.progress.done}/${company.progress.tasks} · ${company.phase}`))),
        React.createElement('button', { key: 'refresh', className: 'vc-btn', onClick: () => { void loadCompanies(); if (slug !== '') void loadDetail(slug) } }, '刷新'),
      ])
      const tabs = React.createElement('div', { className: 'vc-tabs', key: 'tabs' }, [
        ['overview', '总览'], ['org', '组织'], ['orders', '订单·任务'], ['live', '实时'], ['chat', '对话'],
      ].map(([id, label]) => React.createElement('button', {
        key: id, className: 'vc-tab', role: 'tab', 'aria-selected': tab === id, onClick: () => setTab(id),
      }, label)))

      let body
      if (loading) body = React.createElement('div', { className: 'vc-muted', key: 'loading' }, '正在加载公司…')
      else if (companies.length === 0) body = React.createElement(Empty, { key: 'none', text: '还没有虚拟公司。在输入框发「/virtualcompany 用这份文档立项」创建第一家公司。' })
      else if (detail === null) body = React.createElement('div', { className: 'vc-muted', key: 'none-detail' }, '正在加载公司详情…')
      else if (tab === 'overview') body = React.createElement(OverviewTab, { key: 'overview', detail, slug, onBudget: setBudget })
      else if (tab === 'org') body = React.createElement(OrgTab, { key: 'org', detail, onRoster: applyRoster })
      else if (tab === 'orders') body = React.createElement(OrdersTab, { key: 'orders', slug, onOps: runOps })
      else if (tab === 'live') body = React.createElement(LiveTab, { key: 'live', slug })
      else body = React.createElement(ChatTab, { key: 'chat', detail, onChat: sendChat })

      return React.createElement(PanelBoundary, null, React.createElement('div', { className: 'vc-page' }, [
        StyleTag(),
        head,
        tabs,
        error !== '' && React.createElement('div', { key: 'err', className: 'vc-err' }, error),
        body,
      ]))
    }

    function MiniNodes({ nodes }) {
      return React.createElement('div', { className: 'vc-mini' }, nodes.map((node) => React.createElement('div', { key: node.block, className: 'vc-mini-block' }, [
        React.createElement('span', { key: 'id', style: { width: 34, flex: 'none' } }, node.block),
        React.createElement('div', { key: 'tasks', className: 'vc-mini-tasks' }, node.tasks.map((task) => React.createElement('span', {
          key: task.id,
          className: 'vc-dot',
          style: { background: STATUS_COLORS[task.status] ?? STATUS_COLORS.pending, width: 7, height: 7 },
          title: `${task.id} ${task.title} · ${task.status}`,
        }))),
      ])))
    }

    function FloatingBall() {
      const [open, setOpen] = useState(false)
      const [activity, setActivity] = useState(null)
      const [companies, setCompanies] = useState([])
      const [slug, setSlug] = useState(() => localStorage.getItem(STORE_SLUG) ?? '')
      const [error, setError] = useState('')
      const drag = useRef(null)
      const [position, setPosition] = useState(() => {
        try {
          return JSON.parse(localStorage.getItem(STORE_BALL) ?? 'null') ?? { x: null, y: null }
        } catch {
          return { x: null, y: null }
        }
      })

      const refresh = async () => {
        try {
          let target = slug
          if (target === '') {
            const payload = await request('/companies')
            setCompanies(payload.companies)
            target = payload.companies[0]?.slug ?? ''
            if (target !== '') setSlug(target)
          }
          if (target === '') return
          const payload = await request(`/activity?slug=${encodeURIComponent(target)}`)
          setActivity(payload.activity)
          setError('')
        } catch (failure) {
          setError(failure.message)
        }
      }
      useEffect(() => {
        void refresh()
        const timer = window.setInterval(() => { if (!document.hidden) void refresh() }, 6000)
        return () => window.clearInterval(timer)
      }, [slug])

      const onPointerDown = (event) => {
        if (event.button !== 0) return
        const element = event.currentTarget
        const rect = element.getBoundingClientRect()
        drag.current = {
          dx: event.clientX - rect.left,
          dy: event.clientY - rect.top,
          startX: event.clientX,
          startY: event.clientY,
          moved: false,
        }
        element.setPointerCapture(event.pointerId)
      }
      const onPointerMove = (event) => {
        const state = drag.current
        if (state === null) return
        if (!state.moved
          && Math.abs(event.clientX - state.startX) < 4
          && Math.abs(event.clientY - state.startY) < 4) return
        state.moved = true
        setPosition({ x: event.clientX - state.dx, y: event.clientY - state.dy })
      }
      const onPointerUp = () => {
        const state = drag.current
        drag.current = null
        if (state !== null && state.moved) {
          localStorage.setItem(STORE_BALL, JSON.stringify(position))
        } else if (state !== null) {
          setOpen((value) => !value)
        }
      }

      const counts = activity?.counts
      const style = position.x === null
        ? { left: 1150, top: 200 }
        : { left: position.x, top: position.y }

      return React.createElement('div', { className: 'vc-ball', style }, [
        React.createElement('div', {
          key: 'core',
          className: 'vc-ball-core',
          title: '虚拟公司：拖动移动，点击展开',
          onPointerDown,
          onPointerMove,
          onPointerUp,
        }, [
          React.createElement('span', { key: 'n', style: { fontSize: 15 } }, String(counts?.agents ?? '·')),
          React.createElement('span', { key: 'l', style: { fontSize: 9, opacity: 0.75 } }, 'AG'),
        ]),
        open && React.createElement('div', { key: 'panel', className: 'vc-ball-panel' }, [
          React.createElement('div', { key: 'title', className: 'vc-row' }, [
            React.createElement('strong', { key: 't' }, '当前智能体'),
            React.createElement('span', { key: 's', style: { flex: 1 } }),
            React.createElement('button', {
              key: 'x', className: 'vc-btn', style: { padding: '0 6px' }, onClick: () => setOpen(false),
            }, '×'),
          ]),
          error !== '' && React.createElement('div', { key: 'err', className: 'vc-err', style: { fontSize: 11 } }, error),
          React.createElement('div', { key: 'counts', className: 'vc-ball-row' }, [
            React.createElement('span', { key: 'a' }, `活跃 ${counts?.agents ?? 0}`),
            React.createElement('span', { key: 'r' }, `常驻 ${counts?.resident ?? 0}`),
            React.createElement('span', { key: 't' }, `临时 ${counts?.temporary ?? 0}`),
          ]),
          activity !== null && React.createElement('div', { key: 'progress', className: 'vc-ball-row' }, [
            React.createElement('span', { key: 'd' }, `完成 ${activity.progress.done}/${activity.progress.total}`),
            React.createElement('span', { key: 'run' }, `运行 ${activity.progress.running}`),
            React.createElement('span', { key: 'b' }, `阻塞 ${activity.progress.blocked}`),
          ]),
          activity !== null && React.createElement(MiniNodes, { key: 'nodes', nodes: activity.nodes }),
          activity !== null && activity.domainVisible && activity.recent.length > 0 && React.createElement('div', { key: 'recent' }, [
            React.createElement('div', { key: 'h', className: 'vc-muted' }, '同领域命令（已开启可见）'),
            ...activity.recent.slice(0, 5).map((entry) => React.createElement('div', {
              key: `${entry.taskId}-${entry.at}`, className: 'vc-muted', style: { fontSize: 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
            }, `${entry.taskId} ${entry.event}`)),
          ]),
          React.createElement('div', { key: 'foot', className: 'vc-row' }, [
            companies.length > 1 && React.createElement('select', {
              key: 'sel', className: 'vc-select', value: slug, onChange: (event) => setSlug(event.target.value),
            }, companies.map((company) => React.createElement('option', { key: company.slug, value: company.slug }, company.title))),
            React.createElement('span', { key: 's', style: { flex: 1 } }),
            React.createElement('button', { key: 'r', className: 'vc-btn', onClick: () => { void refresh() } }, '刷新'),
          ]),
        ]),
      ])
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

    const inject = ['slots']

    function apply(ctx) {
      injectStyles()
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
        id: 'virtualcompany.ball',
        order: 1300,
      }, FloatingBall))
    }

    module.exports.inject = inject
    module.exports.apply = apply
    return module.exports
  },
})
