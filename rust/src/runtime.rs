// vcflow runtime: token-driven workflow graph scheduler.
//
// Semantics (documented in README):
//   - `edge from -> to [when <expr>]` / `otherwise` fires when `from` finishes.
//     All matching `when` edges fire (parallel fan-out). `otherwise` fires when
//     no `when` edge from the same source matched.
//   - Each fired edge delivers a token to the target node.
//   - Node `join any` (default) starts on the first token; `join all` waits until
//     every incoming edge has delivered a token.
//   - Starting a node consumes its pending tokens.
//   - `retry N` re-runs a failed node in place without firing edges.
//   - Back edges create loops; every node has a per-run attempt cap to stop
//     runaway loops (see `node_max_runs`).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::ast::{EdgeDef, Expr, Lit, NodeDef, Op, Workflow};
use crate::parser::parse_expression;

pub const DEFAULT_NODE_MAX_RUNS: u32 = 50;

#[derive(Debug, Clone)]
pub struct NodeRuntime {
    pub def: NodeDef,
    pub status: String, // idle | queued | running | done | failed | skipped
    pub tokens: BTreeSet<usize>,
    pub attempts: u32,
    pub runs: u32,
    pub retries_used: u32,
    pub output: String,
    pub error: String,
    pub started_at: Option<u64>,
    pub finished_at: Option<u64>,
    pub current_attempt: u32,
    pub capped: bool,
    pub ready_at: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct NodeStartPayload {
    pub run_id: String,
    pub node_id: String,
    pub attempt: u32,
    pub prompt: String,
    pub attrs: BTreeMap<String, Lit>,
}

#[derive(Debug, Clone)]
pub enum BridgeCall {
    Start(NodeStartPayload),
    Cancel {
        run_id: String,
        node_id: String,
        attempt: u32,
    },
    Inject {
        run_id: String,
        node_id: String,
        attempt: u32,
        text: String,
    },
}

#[derive(Debug, Clone)]
pub enum Control {
    Pause,
    Resume,
    Skip { node: String },
    Retry { node: String },
    Kill { node: String },
    Inject { node: String, text: String },
    SetNode { node: String, attrs: BTreeMap<String, Lit> },
    SetInput { name: String, value: String },
}

impl Control {
    pub fn from_json(v: &Value) -> Result<Control, String> {
        let op = v.get("op").and_then(|x| x.as_str()).ok_or("control.op is required")?;
        let node = || -> Result<String, String> {
            v.get("node")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
                .ok_or_else(|| format!("control '{}' requires node", op))
        };
        match op {
            "pause" => Ok(Control::Pause),
            "resume" => Ok(Control::Resume),
            "skip" => Ok(Control::Skip { node: node()? }),
            "retry" => Ok(Control::Retry { node: node()? }),
            "kill" => Ok(Control::Kill { node: node()? }),
            "inject" => {
                let text = v
                    .get("text")
                    .and_then(|x| x.as_str())
                    .ok_or("control 'inject' requires text")?
                    .to_string();
                Ok(Control::Inject { node: node()?, text })
            }
            "setNode" | "set_node" => {
                let attrs_v = v
                    .get("attrs")
                    .and_then(|x| x.as_object())
                    .ok_or("control 'setNode' requires attrs object")?;
                let mut attrs = BTreeMap::new();
                for (k, val) in attrs_v {
                    let lit = match val {
                        Value::String(s) => Lit::Str(s.clone()),
                        Value::Number(n) => Lit::Num(n.as_f64().unwrap_or(0.0)),
                        Value::Bool(b) => Lit::Bool(*b),
                        _ => return Err(format!("setNode attr '{}' must be string|number|bool", k)),
                    };
                    attrs.insert(k.clone(), lit);
                }
                Ok(Control::SetNode { node: node()?, attrs })
            }
            "setInput" | "set_input" => {
                let name = v
                    .get("name")
                    .and_then(|x| x.as_str())
                    .ok_or("control 'setInput' requires name")?
                    .to_string();
                let value = match v.get("value") {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                    None => String::new(),
                };
                Ok(Control::SetInput { name, value })
            }
            other => Err(format!("unknown control op '{}'", other)),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Res {
    Null,
    Str(String),
    Num(f64),
    Bool(bool),
}

impl Res {
    fn truthy(&self) -> bool {
        match self {
            Res::Null => false,
            Res::Bool(b) => *b,
            Res::Num(n) => *n != 0.0,
            Res::Str(s) => !s.is_empty(),
        }
    }

    fn to_text(&self) -> String {
        match self {
            Res::Null => String::new(),
            Res::Str(s) => s.clone(),
            Res::Bool(b) => b.to_string(),
            Res::Num(n) => {
                if n.fract() == 0.0 && n.abs() < 1e15 {
                    format!("{}", *n as i64)
                } else {
                    format!("{}", n)
                }
            }
        }
    }
}

pub struct Runtime {
    pub run_id: String,
    pub wf: Workflow,
    pub inputs: BTreeMap<String, String>,
    pub nodes: Vec<NodeRuntime>,
    pub paused: bool,
    pub finished: bool,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub max_concurrent: usize,
    pub node_max_runs: u32,
    pub pending_inject: BTreeMap<String, Vec<String>>,
    pub events: Vec<Value>,
    pub end_reached: u32,
    index: BTreeMap<String, usize>,
    incoming: Vec<Vec<usize>>,
    outgoing: BTreeMap<String, Vec<usize>>,
}

pub fn event(kind: &str, at: u64, payload: Value) -> Value {
    let mut obj = match payload {
        Value::Object(o) => o,
        _ => serde_json::Map::new(),
    };
    obj.insert("kind".into(), Value::String(kind.to_string()));
    obj.insert("at".into(), json!(at));
    Value::Object(obj)
}

pub fn attrs_json(attrs: &BTreeMap<String, Lit>) -> Value {
    let mut m = serde_json::Map::new();
    for (k, v) in attrs {
        m.insert(k.clone(), v.to_json());
    }
    Value::Object(m)
}

impl Runtime {
    pub fn new(wf: Workflow, run_id: String, max_concurrent: usize, now: u64) -> Runtime {
        let mut index: BTreeMap<String, usize> = BTreeMap::new();
        let mut nodes: Vec<NodeRuntime> = Vec::new();
        for (i, def) in wf.nodes.iter().enumerate() {
            index.insert(def.id.clone(), i);
            nodes.push(NodeRuntime {
                def: def.clone(),
                status: "idle".into(),
                tokens: BTreeSet::new(),
                attempts: 0,
                runs: 0,
                retries_used: 0,
                output: String::new(),
                error: String::new(),
                started_at: None,
                finished_at: None,
                current_attempt: 0,
                capped: false,
                ready_at: None,
            });
        }
        let mut incoming: Vec<Vec<usize>> = vec![Vec::new(); wf.nodes.len()];
        let mut outgoing: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        for (eidx, e) in wf.edges.iter().enumerate() {
            outgoing.entry(e.from.clone()).or_default().push(eidx);
            if let Some(&tidx) = index.get(e.to.as_str()) {
                incoming[tidx].push(eidx);
            }
        }
        let mut inputs: BTreeMap<String, String> = BTreeMap::new();
        for inp in &wf.inputs {
            inputs.insert(inp.name.clone(), inp.default.clone().unwrap_or_default());
        }
        Runtime {
            run_id,
            wf,
            inputs,
            nodes,
            paused: false,
            finished: false,
            started_at: now,
            finished_at: None,
            max_concurrent: max_concurrent.max(1),
            node_max_runs: DEFAULT_NODE_MAX_RUNS,
            pending_inject: BTreeMap::new(),
            events: Vec::new(),
            end_reached: 0,
            index,
            incoming,
            outgoing,
        }
    }

    /// Deliver tokens from `start` edges. Call once before ticking.
    pub fn start(&mut self, now: u64) {
        self.fire_edges("start", now);
    }

    fn push_event(&mut self, kind: &str, at: u64, payload: Value) {
        self.events.push(event(kind, at, payload));
        if self.events.len() > 500 {
            let drop = self.events.len() - 500;
            self.events.drain(0..drop);
        }
    }

    pub fn node_index(&self, id: &str) -> Option<usize> {
        self.index.get(id).copied()
    }

    // ---- expressions ----

    fn eval_var(&self, path: &[String]) -> Res {
        // `nodes.plan.ok` / `node.plan.ok` are accepted as aliases of `plan.ok`.
        let owned;
        let path: &[String] = if path.len() == 3 && (path[0] == "nodes" || path[0] == "node") {
            owned = vec![path[1].clone(), path[2].clone()];
            &owned
        } else {
            path
        };
        if path.len() == 2 {
            match path[0].as_str() {
                "input" => {
                    return self
                        .inputs
                        .get(&path[1])
                        .map(|s| Res::Str(s.clone()))
                        .unwrap_or(Res::Null);
                }
                "env" => {
                    return std::env::var(&path[1])
                        .map(Res::Str)
                        .unwrap_or(Res::Null);
                }
                _ => {}
            }
            if let Some(&idx) = self.index.get(path[0].as_str()) {
                let n = &self.nodes[idx];
                return match path[1].as_str() {
                    "ok" => Res::Bool(n.status == "done"),
                    "failed" => Res::Bool(n.status == "failed"),
                    "skipped" => Res::Bool(n.status == "skipped"),
                    "running" => Res::Bool(n.status == "running"),
                    "queued" => Res::Bool(n.status == "queued"),
                    "done" => Res::Bool(n.status == "done"),
                    "attempts" => Res::Num(n.attempts as f64),
                    "runs" => Res::Num(n.runs as f64),
                    "retries" => Res::Num(n.retries_used as f64),
                    "output" => Res::Str(n.output.clone()),
                    "error" => Res::Str(n.error.clone()),
                    "status" => Res::Str(n.status.clone()),
                    "id" => Res::Str(n.def.id.clone()),
                    _ => Res::Null,
                };
            }
        }
        Res::Null
    }

    fn eval(&self, e: &Expr) -> Res {
        match e {
            Expr::Lit(Lit::Str(s)) => Res::Str(s.clone()),
            Expr::Lit(Lit::Num(n)) => Res::Num(*n),
            Expr::Lit(Lit::Bool(b)) => Res::Bool(*b),
            Expr::Lit(Lit::Map(_)) => Res::Null,
            Expr::Var(path) => self.eval_var(path),
            Expr::Not(x) => Res::Bool(!self.truthy(x)),
            Expr::Neg(x) => match self.eval(x) {
                Res::Num(n) => Res::Num(-n),
                _ => Res::Null,
            },
            Expr::Bin(l, op, r) => match op {
                Op::And => Res::Bool(self.truthy(l) && self.truthy(r)),
                Op::Or => Res::Bool(self.truthy(l) || self.truthy(r)),
                _ => {
                    let a = self.eval(l);
                    let b = self.eval(r);
                    match op {
                        Op::Eq => Res::Bool(values_eq(&a, &b)),
                        Op::Ne => Res::Bool(!values_eq(&a, &b)),
                        Op::Lt | Op::Le | Op::Gt | Op::Ge => Res::Bool(compare(&a, &b, *op)),
                        Op::Contains => match (&a, &b) {
                            (Res::Str(x), Res::Str(y)) => Res::Bool(x.contains(y.as_str())),
                            _ => Res::Bool(false),
                        },
                        Op::Add => match (&a, &b) {
                            (Res::Num(x), Res::Num(y)) => Res::Num(x + y),
                            (Res::Str(x), Res::Str(y)) => Res::Str(format!("{}{}", x, y)),
                            _ => Res::Null,
                        },
                        Op::Sub => match (&a, &b) {
                            (Res::Num(x), Res::Num(y)) => Res::Num(x - y),
                            _ => Res::Null,
                        },
                        _ => Res::Null,
                    }
                }
            },
        }
    }

    fn truthy(&self, e: &Expr) -> bool {
        self.eval(e).truthy()
    }

    /// Replace `{expr}` placeholders in a prompt. Unparseable placeholders are
    /// left as-is so JSON-looking text survives.
    pub fn render_prompt(&self, text: &str) -> String {
        let chars: Vec<char> = text.chars().collect();
        let mut out = String::new();
        let mut i = 0;
        while i < chars.len() {
            if chars[i] != '{' {
                out.push(chars[i]);
                i += 1;
                continue;
            }
            let mut depth = 1usize;
            let mut j = i + 1;
            while j < chars.len() {
                match chars[j] {
                    '{' => depth += 1,
                    '}' => {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    _ => {}
                }
                j += 1;
            }
            if j >= chars.len() {
                out.push(chars[i]);
                i += 1;
                continue;
            }
            let inner: String = chars[i + 1..j].iter().collect();
            match parse_expression(&inner) {
                Ok(expr) => out.push_str(&self.eval(&expr).to_text()),
                Err(_) => {
                    out.push(chars[i]);
                    i += 1;
                    continue;
                }
            }
            i = j + 1;
        }
        out
    }

    // ---- scheduling ----

    fn deliver_token(&mut self, tidx: usize, eidx: usize) {
        let incoming_count = self.incoming[tidx].len();
        let join_all = self.nodes[tidx].def.join_mode() == "all";
        let mut became_queued = false;
        {
            let n = &mut self.nodes[tidx];
            if n.capped {
                return;
            }
            if n.status == "running" {
                n.tokens.insert(eidx);
                return;
            }
            let was_queued = n.status == "queued";
            n.tokens.insert(eidx);
            let ready = if join_all {
                n.tokens.len() >= incoming_count.max(1)
            } else {
                !n.tokens.is_empty()
            };
            if ready && !was_queued {
                n.status = "queued".into();
                n.retries_used = 0;
                became_queued = true;
            }
        }
        if became_queued {
            let id = self.nodes[tidx].def.id.clone();
            self.push_event("node.queued", 0, json!({"node": id}));
        }
    }

    fn fire_edges(&mut self, source: &str, now: u64) {
        let edge_idxs: Vec<usize> = match self.outgoing.get(source) {
            Some(v) => v.clone(),
            None => return,
        };
        let mut fires: Vec<(usize, bool)> = Vec::new();
        let mut matched_when = false;
        for &eidx in &edge_idxs {
            let edge = &self.wf.edges[eidx];
            if edge.otherwise {
                continue;
            }
            let fire = match &edge.guard {
                None => true,
                Some(g) => self.truthy(g),
            };
            if edge.guard.is_some() && fire {
                matched_when = true;
            }
            fires.push((eidx, fire));
        }
        for &eidx in &edge_idxs {
            let edge = &self.wf.edges[eidx];
            if edge.otherwise {
                fires.push((eidx, !matched_when));
            }
        }
        for (eidx, fire) in fires {
            if !fire {
                continue;
            }
            let to = self.wf.edges[eidx].to.clone();
            let from = self.wf.edges[eidx].from.clone();
            if to == "end" {
                self.end_reached += 1;
                self.push_event("edge.end", now, json!({"from": from}));
                continue;
            }
            if let Some(&tidx) = self.index.get(to.as_str()) {
                self.push_event("edge.fired", now, json!({"from": from, "to": to}));
                self.deliver_token(tidx, eidx);
            }
        }
    }

    fn start_node(&mut self, idx: usize, now: u64) -> BridgeCall {
        let def = self.nodes[idx].def.clone();
        let id = def.id.clone();
        let n = &mut self.nodes[idx];
        n.status = "running".into();
        n.ready_at = None;
        n.attempts += 1;
        n.current_attempt = n.attempts;
        n.started_at = Some(now);
        n.finished_at = None;
        n.tokens.clear();
        let attempt = n.attempts;

        let mut prompt = self.render_prompt(def.prompt());
        if let Some(extra) = self.pending_inject.remove(&id) {
            for text in extra {
                prompt.push_str("\n\n");
                prompt.push_str(&text);
            }
        }
        self.push_event("node.started", now, json!({"node": id, "attempt": attempt}));
        // Prompt templates are rendered for agent nodes; shell nodes carry their
        // command in an attr, so render placeholders there too.
        let mut attrs = def.attrs.clone();
        if let Some(Lit::Str(cmd)) = attrs.get("command").cloned() {
            let rendered = self.render_prompt(&cmd);
            attrs.insert("command".into(), Lit::Str(rendered));
        }
        for key in ["workflow", "output"] {
            if let Some(Lit::Str(s)) = attrs.get(key).cloned() {
                attrs.insert(key.into(), Lit::Str(self.render_prompt(&s)));
            }
        }
        if let Some(Lit::Map(map)) = attrs.get("inputs").cloned() {
            let rendered = map
                .into_iter()
                .map(|(k, v)| match v {
                    Lit::Str(s) => (k, Lit::Str(self.render_prompt(&s))),
                    other => (k, other),
                })
                .collect();
            attrs.insert("inputs".into(), Lit::Map(rendered));
        }
        BridgeCall::Start(NodeStartPayload {
            run_id: self.run_id.clone(),
            node_id: id,
            attempt,
            prompt,
            attrs,
        })
    }

    fn finish_node(&mut self, idx: usize, ok: bool, output: String, error: String, now: u64) {
        let def = self.nodes[idx].def.clone();
        let id = def.id.clone();
        let retry_limit = def.retry_limit();
        let over_cap = {
            let runs_after = self.nodes[idx].runs + 1;
            runs_after > self.node_max_runs
        };
        let (ok, error) = if over_cap {
            (false, format!("exceeded max runs per node ({})", self.node_max_runs))
        } else {
            (ok, error)
        };
        let mut retry_pending = false;
        {
            let n = &mut self.nodes[idx];
            n.runs += 1;
            n.finished_at = Some(now);
            n.output = output;
            n.error = error.clone();
            if ok {
                n.status = "done".into();
                n.retries_used = 0;
            } else if over_cap {
                n.status = "failed".into();
                n.capped = true;
            } else if n.retries_used < retry_limit {
                n.retries_used += 1;
                n.status = "queued".into();
                n.started_at = None;
                let backoff = def.duration_attr("backoff");
                n.ready_at = if backoff > 0.0 { Some(now + (backoff * 1000.0) as u64) } else { None };
                retry_pending = true;
            } else {
                n.status = "failed".into();
            }
        }
        if ok {
            self.push_event("node.done", now, json!({"node": id}));
        } else if retry_pending {
            self.push_event(
                "node.retry",
                now,
                json!({"node": id, "retriesUsed": self.nodes[idx].retries_used}),
            );
        } else {
            self.push_event("node.failed", now, json!({"node": id, "error": error}));
        }
        if !retry_pending {
            self.fire_edges(&id, now);
        }
    }

    /// Start up to `max_concurrent` queued nodes, enforce timeouts, settle.
    pub fn tick(&mut self, now: u64) -> Vec<BridgeCall> {
        let mut calls: Vec<BridgeCall> = Vec::new();

        // Timeouts for running nodes.
        let timed_out: Vec<usize> = self
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| {
                if n.status != "running" {
                    return false;
                }
                let limit = n.def.duration_attr("timeout");
                if limit <= 0.0 {
                    return false;
                }
                match n.started_at {
                    Some(st) => now.saturating_sub(st) >= (limit * 1000.0) as u64,
                    None => false,
                }
            })
            .map(|(i, _)| i)
            .collect();
        for idx in timed_out {
            let (node_id, attempt) = {
                let n = &self.nodes[idx];
                (n.def.id.clone(), n.current_attempt)
            };
            calls.push(BridgeCall::Cancel {
                run_id: self.run_id.clone(),
                node_id: node_id.clone(),
                attempt,
            });
            self.finish_node(idx, false, String::new(), "timeout".into(), now);
        }

        if !self.paused {
            let running = self.nodes.iter().filter(|n| n.status == "running").count();
            let mut slots = self.max_concurrent.saturating_sub(running);
            let queued: Vec<usize> = self
                .nodes
                .iter()
                .enumerate()
                .filter(|(_, n)| {
                    n.status == "queued" && n.ready_at.map_or(true, |t| t <= now)
                })
                .map(|(i, _)| i)
                .collect();
            for idx in queued {
                if slots == 0 {
                    break;
                }
                if self.nodes[idx].status != "queued" {
                    continue;
                }
                slots -= 1;
                calls.push(self.start_node(idx, now));
            }
        }

        if !self.finished {
            let active = self
                .nodes
                .iter()
                .any(|n| n.status == "running" || n.status == "queued" || !n.tokens.is_empty());
            if !active {
                self.finished = true;
                self.finished_at = Some(now);
                self.push_event("workflow.finished", now, json!({}));
            }
        }
        calls
    }

    pub fn on_result(
        &mut self,
        node_id: &str,
        attempt: u32,
        ok: bool,
        output: String,
        error: String,
        now: u64,
    ) -> Vec<BridgeCall> {
        let idx = match self.index.get(node_id) {
            Some(&i) => i,
            None => return Vec::new(),
        };
        let n = &self.nodes[idx];
        if n.status != "running" || n.current_attempt != attempt {
            return Vec::new();
        }
        self.finish_node(idx, ok, output, error, now);
        Vec::new()
    }

    pub fn control(&mut self, cmd: Control, now: u64) -> Result<Vec<BridgeCall>, String> {
        let mut calls = Vec::new();
        match cmd {
            Control::Pause => {
                self.paused = true;
                self.push_event("workflow.paused", now, json!({}));
            }
            Control::Resume => {
                self.paused = false;
                self.push_event("workflow.resumed", now, json!({}));
            }
            Control::SetInput { name, value } => {
                self.inputs.insert(name.clone(), value);
                self.push_event("input.set", now, json!({"name": name}));
            }
            Control::Inject { node, text } => {
                if let Some(&idx) = self.index.get(node.as_str()) {
                    let n = &self.nodes[idx];
                    if n.status == "running" {
                        calls.push(BridgeCall::Inject {
                            run_id: self.run_id.clone(),
                            node_id: node.clone(),
                            attempt: n.current_attempt,
                            text,
                        });
                    } else {
                        self.pending_inject.entry(node.clone()).or_default().push(text);
                    }
                    self.push_event("node.injected", now, json!({"node": node}));
                } else {
                    return Err(format!("unknown node '{}'", node));
                }
            }
            Control::SetNode { node, attrs } => {
                let idx = *self
                    .index
                    .get(node.as_str())
                    .ok_or_else(|| format!("unknown node '{}'", node))?;
                for (k, v) in attrs {
                    self.nodes[idx].def.attrs.insert(k, v);
                }
                self.push_event("node.updated", now, json!({"node": node}));
            }
            Control::Skip { node } => {
                let idx = *self
                    .index
                    .get(node.as_str())
                    .ok_or_else(|| format!("unknown node '{}'", node))?;
                {
                    let n = &mut self.nodes[idx];
                    if n.status == "running" {
                        calls.push(BridgeCall::Cancel {
                            run_id: self.run_id.clone(),
                            node_id: node.clone(),
                            attempt: n.current_attempt,
                        });
                    }
                    n.status = "skipped".into();
                    n.tokens.clear();
                    n.started_at = None;
                    n.finished_at = Some(now);
                }
                self.push_event("node.skipped", now, json!({"node": node}));
                self.fire_edges(&node, now);
            }
            Control::Retry { node } => {
                let idx = *self
                    .index
                    .get(node.as_str())
                    .ok_or_else(|| format!("unknown node '{}'", node))?;
                {
                    let n = &mut self.nodes[idx];
                    if n.status == "running" {
                        calls.push(BridgeCall::Cancel {
                            run_id: self.run_id.clone(),
                            node_id: node.clone(),
                            attempt: n.current_attempt,
                        });
                    }
                    n.status = "queued".into();
                    n.retries_used = 0;
                    n.started_at = None;
                    n.capped = false;
                }
                self.push_event("node.retryRequested", now, json!({"node": node}));
            }
            Control::Kill { node } => {
                let idx = *self
                    .index
                    .get(node.as_str())
                    .ok_or_else(|| format!("unknown node '{}'", node))?;
                {
                    let n = &mut self.nodes[idx];
                    if n.status == "running" {
                        calls.push(BridgeCall::Cancel {
                            run_id: self.run_id.clone(),
                            node_id: node.clone(),
                            attempt: n.current_attempt,
                        });
                    }
                    n.status = "failed".into();
                    n.error = "killed".into();
                    n.started_at = None;
                    n.finished_at = Some(now);
                }
                self.push_event("node.killed", now, json!({"node": node}));
                self.fire_edges(&node, now);
            }
        }
        Ok(calls)
    }

    // ---- views ----

    pub fn snapshot(&self) -> Value {
        let nodes: Vec<Value> = self
            .nodes
            .iter()
            .map(|n| {
                json!({
                    "id": n.def.id,
                    "status": n.status,
                    "ok": n.status == "done",
                    "failed": n.status == "failed",
                    "skipped": n.status == "skipped",
                    "running": n.status == "running",
                    "attempts": n.attempts,
                    "runs": n.runs,
                    "retriesUsed": n.retries_used,
                    "startedAt": n.started_at,
                    "finishedAt": n.finished_at,
                    "output": n.output,
                    "error": n.error,
                    "attrs": attrs_json(&n.def.attrs),
                })
            })
            .collect();
        let edges: Vec<Value> = self
            .wf
            .edges
            .iter()
            .map(|e| {
                json!({
                    "from": e.from,
                    "to": e.to,
                    "when": e.guard.as_ref().map(|g| g.to_text()),
                    "otherwise": e.otherwise,
                })
            })
            .collect();
        json!({
            "runId": self.run_id,
            "workflow": self.wf.name,
            "run": {
                "id": self.run_id,
                "workflow": self.wf.name,
                "paused": self.paused,
                "finished": self.finished,
                "startedAt": self.started_at,
                "finishedAt": self.finished_at,
                "endReached": self.end_reached,
                "maxConcurrent": self.max_concurrent,
            },
            "inputs": self.inputs,
            "nodes": nodes,
            "edges": edges,
            "events": self.events,
        })
    }

    pub fn graph_json(&self) -> Value {
        graph_json(&self.wf)
    }
}

pub fn graph_json(wf: &Workflow) -> Value {
    json!({
        "name": wf.name,
        "inputs": wf.inputs.iter().map(|i| json!({"name": i.name, "default": i.default})).collect::<Vec<_>>(),
        "nodes": wf.nodes.iter().map(|n| json!({
            "id": n.id,
            "attrs": attrs_json(&n.attrs),
            "prompt": n.prompt(),
        })).collect::<Vec<_>>(),
        "edges": wf.edges.iter().map(|e| edge_json(e)).collect::<Vec<_>>(),
    })
}

fn edge_json(e: &EdgeDef) -> Value {
    json!({
        "from": e.from,
        "to": e.to,
        "when": e.guard.as_ref().map(|g| g.to_text()),
        "otherwise": e.otherwise,
    })
}

fn values_eq(a: &Res, b: &Res) -> bool {
    match (a, b) {
        (Res::Null, Res::Null) => true,
        (Res::Str(x), Res::Str(y)) => x == y,
        (Res::Num(x), Res::Num(y)) => x == y,
        (Res::Bool(x), Res::Bool(y)) => x == y,
        _ => false,
    }
}

fn compare(a: &Res, b: &Res, op: Op) -> bool {
    let ord = match (a, b) {
        (Res::Num(x), Res::Num(y)) => x.partial_cmp(y),
        (Res::Str(x), Res::Str(y)) => Some(x.cmp(y)),
        _ => None,
    };
    match (ord, op) {
        (Some(o), Op::Lt) => o == std::cmp::Ordering::Less,
        (Some(o), Op::Le) => o != std::cmp::Ordering::Greater,
        (Some(o), Op::Gt) => o == std::cmp::Ordering::Greater,
        (Some(o), Op::Ge) => o != std::cmp::Ordering::Less,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parser::Parser;

    const WF: &str = r#"
workflow "demo" {
  input brief = "默认需求"

  node research {
    prompt "调研 {input.brief}"
    retry 1
  }

  node design {
    prompt "基于 {research.output} 设计"
  }

  node build {
    prompt "构建"
  }

  edge start -> research
  edge research -> design when research.ok
  edge research -> design otherwise
  edge design -> build
  edge build -> end
}
"#;

    fn rt() -> Runtime {
        let wf = Parser::parse(WF).unwrap();
        let mut r = Runtime::new(wf, "run-1".into(), 4, 100);
        r.start(100);
        r
    }

    fn start_calls(calls: Vec<BridgeCall>) -> Vec<(String, u32, String)> {
        calls
            .into_iter()
            .filter_map(|c| match c {
                BridgeCall::Start(p) => Some((p.node_id, p.attempt, p.prompt)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn template_node_aliases() {
        let wf = Parser::parse(r#"
workflow "alias" {
  input brief = "需求"
  node a { prompt "A" }
  node b { prompt "B {a.output} {nodes.a.ok} {node.a.output}" }
  edge start -> a
  edge a -> b
  edge b -> end
}
"#).unwrap();
        let mut r = Runtime::new(wf, "run-alias".into(), 2, 100);
        r.start(100);
        r.tick(100);
        r.on_result("a", 1, true, "结果A".into(), "".into(), 200);
        let s = start_calls(r.tick(200));
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].0, "b");
        assert_eq!(s[0].2, "B 结果A true 结果A");
    }

    #[test]
    fn linear_flow() {
        let mut r = rt();
        let s = start_calls(r.tick(100));
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].0, "research");
        assert_eq!(s[0].2, "调研 默认需求");
        r.on_result("research", 1, true, "调研结果".into(), "".into(), 200);
        let s = start_calls(r.tick(200));
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].0, "design");
        assert_eq!(s[0].2, "基于 调研结果 设计");
        assert!(!r.finished);
        r.on_result("design", 1, true, "设计稿".into(), "".into(), 300);
        let s = start_calls(r.tick(300));
        assert_eq!(s[0].0, "build");
        r.on_result("build", 1, true, "ok".into(), "".into(), 400);
        let _ = r.tick(400);
        assert!(r.finished);
    }

    #[test]
    fn backoff_delays_retry() {
        let wf = Parser::parse(
            r#"
workflow "backoff" {
  node a { prompt "a" }
  edge start -> a
  edge a -> end
}
"#,
        )
        .unwrap();
        let mut wf = wf;
        // add retry + backoff attrs programmatically
        if let Some(n) = wf.nodes.iter_mut().find(|n| n.id == "a") {
            n.attrs.insert("retry".into(), Lit::Num(1.0));
            n.attrs.insert("backoff".into(), Lit::Str("5s".into()));
        }
        let mut r = Runtime::new(wf, "run".into(), 1, 0);
        r.start(100);
        assert_eq!(start_calls(r.tick(100)).len(), 1);
        r.on_result("a", 1, false, "".into(), "boom".into(), 200);
        // queued but not ready until 200 + 5000
        assert_eq!(start_calls(r.tick(300)).len(), 0);
        let s = start_calls(r.tick(5199));
        assert_eq!(s.len(), 0);
        let s = start_calls(r.tick(5200));
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].0, "a");
        assert_eq!(s[0].1, 2);
    }

    #[test]
    fn retry_then_failure_uses_otherwise_edge() {
        let mut r = rt();
        r.tick(100);
        r.on_result("research", 1, false, "".into(), "boom".into(), 200);
        // retry: research is queued again, no edge to design yet
        let s = start_calls(r.tick(200));
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].0, "research");
        assert_eq!(s[0].1, 2);
        r.on_result("research", 2, false, "".into(), "boom2".into(), 300);
        let s = start_calls(r.tick(300));
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].0, "design"); // otherwise edge
    }

    #[test]
    fn parallel_fanout_and_join_all() {
        let wf = Parser::parse(
            r#"
workflow "par" {
  node a { prompt "a" }
  node b { prompt "b" }
  node join { prompt "join"; join all }
  edge start -> a
  edge start -> b
  edge a -> join
  edge b -> join
  edge join -> end
}
"#,
        )
        .unwrap();
        let mut r = Runtime::new(wf, "run".into(), 4, 0);
        r.start(0);
        let s = start_calls(r.tick(0));
        assert_eq!(s.len(), 2);
        r.on_result("a", 1, true, "A".into(), "".into(), 10);
        let s = start_calls(r.tick(10));
        assert_eq!(s.len(), 0); // join waits for b
        r.on_result("b", 1, true, "B".into(), "".into(), 20);
        let s = start_calls(r.tick(20));
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].0, "join");
    }

    #[test]
    fn loop_back_edge_until_condition() {
        let wf = Parser::parse(
            r#"
workflow "loop" {
  input want = "PASS"
  node work { prompt "try" }
  node done { prompt "finish" }
  edge start -> work
  edge work -> done when work.output contains "PASS"
  edge work -> work otherwise
  edge done -> end
}
"#,
        )
        .unwrap();
        let mut r = Runtime::new(wf, "run".into(), 4, 0);
        r.start(0);
        r.tick(0);
        r.on_result("work", 1, true, "FAIL".into(), "".into(), 10);
        let s = start_calls(r.tick(10));
        assert_eq!(s[0].0, "work");
        r.on_result("work", 2, true, "PASS".into(), "".into(), 20);
        let s = start_calls(r.tick(20));
        assert_eq!(s[0].0, "done");
    }

    #[test]
    fn max_runs_stops_runaway_loop() {
        let wf = Parser::parse(
            r#"
workflow "runaway" {
  node w { prompt "x" }
  edge start -> w
  edge w -> w
}
"#,
        )
        .unwrap();
        let mut r = Runtime::new(wf, "run".into(), 4, 0);
        r.node_max_runs = 3;
        r.start(0);
        for i in 0..6u64 {
            let s = start_calls(r.tick(i * 10));
            if s.is_empty() {
                break;
            }
            r.on_result("w", (i + 1) as u32, true, "ok".into(), "".into(), i * 10 + 1);
        }
        let _ = r.tick(100);
        assert!(r.finished);
        assert_eq!(r.nodes[0].status, "failed");
        assert!(r.nodes[0].error.contains("max runs"));
    }

    #[test]
    fn control_pause_resume_and_inject() {
        let mut r = rt();
        let _ = r.tick(100);
        r.control(Control::Pause, 110).unwrap();
        r.on_result("research", 1, true, "R".into(), "".into(), 120);
        let s = start_calls(r.tick(130));
        assert_eq!(s.len(), 0);
        r.control(Control::Resume, 140).unwrap();
        let s = start_calls(r.tick(150));
        assert_eq!(s[0].0, "design");
        // design is running now: inject goes out as a bridge call immediately.
        let calls = r.control(Control::Inject { node: "design".into(), text: "加急".into() }, 160).unwrap();
        assert_eq!(calls.len(), 1);
        match &calls[0] {
            BridgeCall::Inject { node_id, text, .. } => {
                assert_eq!(node_id, "design");
                assert_eq!(text, "加急");
            }
            other => panic!("expected inject call, got {:?}", other),
        }
        // a node that is not running yet queues the message for its next start
        let mut r2 = rt();
        r2.control(Control::Inject { node: "design".into(), text: "排队".into() }, 5).unwrap();
        assert!(r2.pending_inject["design"].contains(&"排队".to_string()));
    }

    #[test]
    fn set_node_overrides_prompt_and_temperature() {
        let mut r = rt();
        r.tick(100);
        let mut attrs = BTreeMap::new();
        attrs.insert("prompt".into(), Lit::Str("新提示".into()));
        r.control(Control::SetNode { node: "research".into(), attrs }, 150).unwrap();
        // research is running; its result then goes to design. Force retry to use the new prompt.
        r.on_result("research", 1, false, String::new(), "x".into(), 160);
        let s = start_calls(r.tick(170));
        assert_eq!(s[0].0, "research");
        assert_eq!(s[0].2, "新提示");
    }

    #[test]
    fn timeout_fails_a_stuck_node() {
        let wf = Parser::parse(
            r#"
workflow "t" {
  node w { prompt "x"; timeout "1s" }
  edge start -> w
}
"#,
        )
        .unwrap();
        let mut r = Runtime::new(wf, "run".into(), 4, 0);
        r.start(0);
        r.tick(0);
        let calls = r.tick(1500);
        assert!(matches!(calls.get(0), Some(BridgeCall::Cancel { node_id, .. }) if node_id == "w"));
        assert_eq!(r.nodes[0].status, "failed");
        assert_eq!(r.nodes[0].error, "timeout");
    }

    #[test]
    fn start_node_renders_workflow_output_inputs() {
        let wf = Parser::parse(
            r#"
workflow "parent" {
  input topic = "alpha"
  node sub {
    kind "workflow"
    workflow "sub/{input.topic}.vcwf"
    output "{input.topic}-out"
    inputs {
      a "{input.topic}"
      b = 2
      c true
      d ident
    }
  }
  edge start -> sub
  edge sub -> end
}
"#,
        )
        .unwrap();
        let mut r = Runtime::new(wf, "run-wf".into(), 1, 0);
        r.start(0);
        let start = r
            .tick(0)
            .into_iter()
            .find_map(|c| match c {
                BridgeCall::Start(p) => Some(p),
                _ => None,
            })
            .expect("workflow node start");
        assert_eq!(start.node_id, "sub");
        assert_eq!(start.run_id, "run-wf");
        assert_eq!(
            start.attrs.get("workflow"),
            Some(&Lit::Str("sub/alpha.vcwf".into()))
        );
        assert_eq!(
            start.attrs.get("output"),
            Some(&Lit::Str("alpha-out".into()))
        );
        match start.attrs.get("inputs") {
            Some(Lit::Map(map)) => {
                assert_eq!(map.get("a"), Some(&Lit::Str("alpha".into())));
                assert_eq!(map.get("b"), Some(&Lit::Num(2.0)));
                assert_eq!(map.get("c"), Some(&Lit::Bool(true)));
                assert_eq!(map.get("d"), Some(&Lit::Str("ident".into())));
            }
            other => panic!("expected inputs map in start attrs, got {:?}", other),
        }
        let graph = graph_json(&r.wf);
        assert_eq!(graph["nodes"][0]["id"], "sub");
        assert!(graph["nodes"][0]["attrs"]["inputs"].is_object());
    }

    #[test]
    fn bridge_cancel_and_inject_carry_run_id() {
        let mut r = rt();
        r.tick(100);
        let calls = r
            .control(
                Control::Inject { node: "research".into(), text: "加急".into() },
                110,
            )
            .unwrap();
        match calls.get(0) {
            Some(BridgeCall::Inject { run_id, node_id, text, .. }) => {
                assert_eq!(run_id, "run-1");
                assert_eq!(node_id, "research");
                assert_eq!(text, "加急");
            }
            other => panic!("expected inject call, got {:?}", other),
        }
        let calls = r
            .control(Control::Kill { node: "research".into() }, 120)
            .unwrap();
        match calls.get(0) {
            Some(BridgeCall::Cancel { run_id, node_id, .. }) => {
                assert_eq!(run_id, "run-1");
                assert_eq!(node_id, "research");
            }
            other => panic!("expected cancel call, got {:?}", other),
        }
    }
}
