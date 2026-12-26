// vcflow CLI + local HTTP server.
//
//   vcflow parse <file> [--json|--check]
//   vcflow run <file> --run-id ID [--bridge URL --bridge-token T] [--listen PORT]
//                    [--token T] [--state FILE] [--max-concurrency N]
//                    [--mock ok|fail|fail-once] [--exit-on-finish] [--input k=v]...
//   vcflow version

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use vcflow::ast::Lit;
use vcflow::parser::Parser;
use vcflow::runtime::{BridgeCall, Control, NodeStartPayload, Runtime};

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(|s| s.as_str()) {
        Some("parse") => cmd_parse(&args[1..]),
        Some("run") => {
            if let Err(e) = cmd_run(&args[1..]) {
                eprintln!("error: {}", e);
                std::process::exit(1);
            }
        }
        Some("version") | Some("--version") => {
            println!("vcflow {}", env!("CARGO_PKG_VERSION"))
        }
        _ => {
            eprintln!(
                "usage:\n  vcflow parse <file> [--json|--check]\n  vcflow run <file> --run-id ID [--bridge URL --bridge-token T] [--listen PORT] [--token T] [--state FILE] [--max-concurrency N] [--mock ok|fail|fail-once] [--exit-on-finish] [--input k=v]...\n  vcflow version"
            );
            std::process::exit(2);
        }
    }
}

fn cmd_parse(args: &[String]) {
    let json_out = args.iter().any(|a| a == "--json");
    let check = args.iter().any(|a| a == "--check");
    let file = match args.iter().find(|a| !a.starts_with("--")) {
        Some(f) => f,
        None => {
            eprintln!("parse: missing workflow file");
            std::process::exit(2);
        }
    };
    let src = match std::fs::read_to_string(file) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("error: cannot read {}: {}", file, e);
            std::process::exit(1);
        }
    };
    match Parser::parse(&src) {
        Ok(wf) => {
            if check {
                println!(
                    "ok: {} ({} nodes, {} edges)",
                    wf.name,
                    wf.nodes.len(),
                    wf.edges.len()
                );
            } else if json_out {
                println!("{}", vcflow::runtime::graph_json(&wf));
            } else {
                println!(
                    "workflow \"{}\": {} nodes, {} edges",
                    wf.name,
                    wf.nodes.len(),
                    wf.edges.len()
                );
            }
        }
        Err(e) => {
            eprintln!("parse error: {}", e);
            std::process::exit(1);
        }
    }
}

// ---------- HTTP bridge wire types ----------

struct PostMsg {
    path: String,
    body: Value,
    reply: mpsc::Sender<(u16, Value)>,
}

enum HttpMsg {
    Post(PostMsg),
}

struct BridgeCfg {
    url: String,
    token: String,
}

fn cmd_run(args: &[String]) -> Result<(), String> {
    let mut file: Option<String> = None;
    let mut run_id = String::from("run");
    let mut bridge = BridgeCfg {
        url: String::new(),
        token: String::new(),
    };
    let mut listen_port: u16 = 0;
    let mut token = String::new();
    let mut state_file: Option<String> = None;
    let mut max_concurrency: usize = 8;
    let mut mock = String::new();
    let mut exit_on_finish = false;
    let mut inputs: Vec<(String, String)> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        macro_rules! next_val {
            () => {{
                i += 1;
                args.get(i)
                    .cloned()
                    .ok_or_else(|| format!("missing value for {}", a))?
            }};
        }
        match a {
            "--run-id" => run_id = next_val!(),
            "--bridge" => bridge.url = next_val!(),
            "--bridge-token" => bridge.token = next_val!(),
            "--listen" => {
                listen_port = next_val!()
                    .parse()
                    .map_err(|_| "invalid --listen port".to_string())?
            }
            "--token" => token = next_val!(),
            "--state" => state_file = Some(next_val!()),
            "--max-concurrency" => {
                max_concurrency = next_val!()
                    .parse()
                    .map_err(|_| "invalid --max-concurrency".to_string())?
            }
            "--mock" => mock = next_val!(),
            "--exit-on-finish" => exit_on_finish = true,
            "--input" => {
                let kv = next_val!();
                match kv.find('=') {
                    Some(pos) => inputs.push((kv[..pos].to_string(), kv[pos + 1..].to_string())),
                    None => inputs.push((kv, String::new())),
                }
            }
            other if other.starts_with("--") => return Err(format!("unknown option {}", other)),
            other => {
                if file.is_none() {
                    file = Some(other.to_string());
                } else {
                    return Err(format!("unexpected argument {}", other));
                }
            }
        }
        i += 1;
    }

    let file = file.ok_or("run: missing workflow file")?;
    let src = std::fs::read_to_string(&file).map_err(|e| format!("cannot read {}: {}", file, e))?;
    let wf = Parser::parse(&src).map_err(|e| format!("parse error: {}", e))?;

    let mut rt = Runtime::new(wf, run_id.clone(), max_concurrency, now_ms());
    for (k, v) in inputs {
        rt.control(Control::SetInput { name: k, value: v }, now_ms())?;
    }
    rt.start(now_ms());

    // Local HTTP server.
    let addr = format!("127.0.0.1:{}", listen_port);
    let server = tiny_http::Server::http(&addr).map_err(|e| format!("cannot listen on {}: {}", addr, e))?;
    let port = match server.server_addr() {
        tiny_http::ListenAddr::IP(s) => s.port(),
        _ => listen_port,
    };

    let status_arc: Arc<Mutex<Value>> = Arc::new(Mutex::new(rt.snapshot()));
    let graph_arc: Arc<Value> = Arc::new(rt.graph_json());
    let (tx, rx) = mpsc::channel::<HttpMsg>();
    {
        let tx = tx.clone();
        let status_arc = status_arc.clone();
        let graph_arc = graph_arc.clone();
        let auth = token.clone();
        thread::spawn(move || http_loop(server, auth, status_arc, graph_arc, tx));
    }

    println!(
        "{}",
        json!({"type": "ready", "port": port, "token": token, "runId": run_id})
    );
    let _ = std::io::stdout().flush();

    let mut last_snapshot = String::new();
    let mut shutdown = false;
    let mut dirty = true;
    let mut pending_calls: Vec<BridgeCall> = Vec::new();
    let mut finished_announced = false;

    loop {
        let now = now_ms();

        if dirty {
            let mut calls = rt.tick(now);
            if !pending_calls.is_empty() {
                calls.extend(pending_calls.drain(..));
            }
            if mock.is_empty() {
                for c in calls {
                    dispatch_bridge(&bridge, c, &mut rt, now);
                }
            } else {
                // Mock mode: settle everything that is immediately startable.
                loop {
                    let mut progressed = false;
                    for c in calls {
                        if let BridgeCall::Start(p) = c {
                            mock_finish(&mut rt, &mock, &p, now);
                            progressed = true;
                        }
                    }
                    if !progressed {
                        break;
                    }
                    calls = rt.tick(now);
                    if calls.is_empty() {
                        break;
                    }
                }
            }

            refresh(&rt, &state_file, &status_arc, &mut last_snapshot);

            if rt.finished && !finished_announced {
                finished_announced = true;
                println!("{}", json!({"type": "finished", "runId": run_id}));
                let _ = std::io::stdout().flush();
                if exit_on_finish {
                    shutdown = true;
                }
            }
            dirty = false;
        }

        if shutdown {
            break;
        }

        match rx.recv_timeout(Duration::from_millis(150)) {
            Ok(HttpMsg::Post(msg)) => {
                handle_msg(msg, &mut rt, &mut pending_calls, &mut shutdown, &mut dirty, now_ms());
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                dirty = true;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    refresh(&rt, &state_file, &status_arc, &mut last_snapshot);
    Ok(())
}

fn mock_finish(rt: &mut Runtime, mode: &str, p: &NodeStartPayload, now: u64) {
    let (ok, output, error) = match mode {
        "fail" => (false, String::new(), "mock failure".to_string()),
        "fail-once" => {
            if p.attempt <= 1 {
                (false, String::new(), "mock failure (attempt 1)".to_string())
            } else {
                (true, format!("[mock ok] {}", p.node_id), String::new())
            }
        }
        _ => {
            let preview: String = p.prompt.chars().take(160).collect();
            (true, format!("[mock ok] {}", preview), String::new())
        }
    };
    let calls = rt.on_result(&p.node_id, p.attempt, ok, output, error, now);
    // Results never produce immediate bridge calls, but ignore any future ones.
    let _ = calls;
}

fn attrs_to_json(attrs: &BTreeMap<String, Lit>) -> Value {
    let mut m = serde_json::Map::new();
    for (k, v) in attrs {
        m.insert(k.clone(), v.to_json());
    }
    Value::Object(m)
}

fn dispatch_bridge(cfg: &BridgeCfg, call: BridgeCall, rt: &mut Runtime, now: u64) {
    let (path, body) = match &call {
        BridgeCall::Start(p) => (
            "/bridge/node-start",
            json!({
                "runId": p.run_id,
                "nodeId": p.node_id,
                "attempt": p.attempt,
                "prompt": p.prompt,
                "attrs": attrs_to_json(&p.attrs),
            }),
        ),
        BridgeCall::Cancel {
            run_id,
            node_id,
            attempt,
        } => (
            "/bridge/node-cancel",
            json!({"runId": run_id, "nodeId": node_id, "attempt": attempt}),
        ),
        BridgeCall::Inject {
            run_id,
            node_id,
            attempt,
            text,
        } => (
            "/bridge/node-inject",
            json!({"runId": run_id, "nodeId": node_id, "attempt": attempt, "text": text}),
        ),
    };

    if cfg.url.is_empty() {
        if let BridgeCall::Start(p) = &call {
            rt.on_result(
                &p.node_id,
                p.attempt,
                false,
                String::new(),
                "no bridge configured".to_string(),
                now,
            );
        }
        return;
    }

    let url = format!("{}{}", cfg.url.trim_end_matches('/'), path);
    let mut req = ureq::post(&url).timeout(Duration::from_secs(10));
    if !cfg.token.is_empty() {
        req = req.set("x-vc-token", &cfg.token);
    }
    if let Err(e) = req.send_json(body) {
        eprintln!("[vcflow] bridge call {} failed: {}", url, e);
        if let BridgeCall::Start(p) = &call {
            rt.on_result(
                &p.node_id,
                p.attempt,
                false,
                String::new(),
                format!("bridge error: {}", e),
                now,
            );
        }
    }
}

fn refresh(
    rt: &Runtime,
    state_file: &Option<String>,
    status_arc: &Arc<Mutex<Value>>,
    last: &mut String,
) {
    let snap = rt.snapshot();
    let s = snap.to_string();
    if &s != last {
        if let Some(path) = state_file {
            if let Err(error) = std::fs::write(path, &s) {
                eprintln!("state write failed for {}: {}", path, error);
            }
        }
        if let Ok(mut g) = status_arc.lock() {
            *g = snap;
        }
        *last = s;
    }
}

fn handle_msg(
    msg: PostMsg,
    rt: &mut Runtime,
    pending: &mut Vec<BridgeCall>,
    shutdown: &mut bool,
    dirty: &mut bool,
    now: u64,
) {
    let resp: (u16, Value) = match msg.path.as_str() {
        "/callback" => {
            let node = msg
                .body
                .get("nodeId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let attempt = msg
                .body
                .get("attempt")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32;
            let ok = msg.body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            let output = msg
                .body
                .get("output")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let error = msg
                .body
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let calls = rt.on_result(&node, attempt, ok, output, error, now);
            pending.extend(calls);
            *dirty = true;
            (200, json!({"ok": true}))
        }
        "/control" => match Control::from_json(&msg.body) {
            Ok(cmd) => match rt.control(cmd, now) {
                Ok(calls) => {
                    pending.extend(calls);
                    *dirty = true;
                    (200, json!({"ok": true}))
                }
                Err(e) => (400, json!({"ok": false, "error": e})),
            },
            Err(e) => (400, json!({"ok": false, "error": e})),
        },
        "/input" => {
            let mut results: Vec<Result<Vec<BridgeCall>, String>> = Vec::new();
            if let Some(vals) = msg.body.get("values").and_then(|v| v.as_object()) {
                for (k, v) in vals {
                    let s = v
                        .as_str()
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| v.to_string());
                    results.push(rt.control(Control::SetInput { name: k.clone(), value: s }, now));
                }
            } else if let (Some(n), Some(v)) = (
                msg.body.get("name").and_then(|v| v.as_str()),
                msg.body.get("value"),
            ) {
                let s = v
                    .as_str()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| v.to_string());
                results.push(rt.control(
                    Control::SetInput {
                        name: n.to_string(),
                        value: s,
                    },
                    now,
                ));
            }
            let errs: Vec<String> = results.iter().filter_map(|r| r.as_ref().err().cloned()).collect();
            *dirty = true;
            if errs.is_empty() {
                (200, json!({"ok": true}))
            } else {
                (400, json!({"ok": false, "error": errs.join("; ")}))
            }
        }
        "/shutdown" => {
            *shutdown = true;
            (200, json!({"ok": true}))
        }
        _ => (404, json!({"ok": false, "error": "not found"})),
    };
    let _ = msg.reply.send(resp);
}

fn split_url(url: &str) -> (&str, Option<&str>) {
    match url.find('?') {
        Some(pos) => (&url[..pos], Some(&url[pos + 1..])),
        None => (url, None),
    }
}

fn query_token(query: Option<&str>) -> Option<String> {
    let q = query?;
    for part in q.split('&') {
        if let Some(rest) = part.strip_prefix("token=") {
            return Some(rest.to_string());
        }
    }
    None
}

fn http_loop(
    server: tiny_http::Server,
    token: String,
    status: Arc<Mutex<Value>>,
    graph: Arc<Value>,
    tx: mpsc::Sender<HttpMsg>,
) {
    for mut req in server.incoming_requests() {
        let method = req.method().as_str().to_string();
        let url = req.url().to_string();
        let (path, query) = split_url(&url);

        if !token.is_empty() {
            let header_ok = req.headers().iter().any(|h| {
                h.field.as_str().as_str().eq_ignore_ascii_case("x-vc-token")
                    && h.value.as_str() == token
            });
            let query_ok = query_token(query).as_deref() == Some(token.as_str());
            if !header_ok && !query_ok {
                let _ = respond_json(req, 401, &json!({"ok": false, "error": "unauthorized"}));
                continue;
            }
        }

        if method == "GET" {
            let body = match path {
                "/status" => status
                    .lock()
                    .map(|v| v.clone())
                    .unwrap_or_else(|_| json!({})),
                "/graph" => (*graph).clone(),
                "/health" => json!({"ok": true}),
                _ => {
                    let _ = respond_json(req, 404, &json!({"ok": false, "error": "not found"}));
                    continue;
                }
            };
            let _ = respond_json(req, 200, &body);
            continue;
        }

        if method == "POST" {
            let mut buf = String::new();
            let _ = req.as_reader().read_to_string(&mut buf);
            let body: Value = serde_json::from_str(&buf).unwrap_or(Value::Null);
            let (rtx, rrx) = mpsc::channel();
            if tx
                .send(HttpMsg::Post(PostMsg {
                    path: path.to_string(),
                    body,
                    reply: rtx,
                }))
                .is_err()
            {
                let _ = respond_json(req, 503, &json!({"ok": false, "error": "runtime gone"}));
                continue;
            }
            match rrx.recv_timeout(Duration::from_secs(5)) {
                Ok((code, v)) => {
                    let _ = respond_json(req, code, &v);
                }
                Err(_) => {
                    let _ = respond_json(req, 504, &json!({"ok": false, "error": "runtime timeout"}));
                }
            }
            continue;
        }

        let _ = respond_json(req, 405, &json!({"ok": false, "error": "method not allowed"}));
    }
}

fn respond_json(mut req: tiny_http::Request, status: u16, v: &Value) -> Result<(), ()> {
    let body = v.to_string();
    let header = tiny_http::Header::from_bytes(
        &b"content-type"[..],
        &b"application/json; charset=utf-8"[..],
    )
    .map_err(|_| ())?;
    let resp = tiny_http::Response::from_string(body)
        .with_status_code(status)
        .with_header(header);
    req.respond(resp).map_err(|_| ())
}
