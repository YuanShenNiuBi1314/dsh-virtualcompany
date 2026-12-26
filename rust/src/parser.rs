// vcflow parser: `.vcwf` source -> Workflow AST.

use std::collections::{BTreeMap, BTreeSet};

use crate::ast::*;
use crate::lexer::{Lexer, Tok, Token};

pub struct Parser {
    toks: Vec<Token>,
    i: usize,
}

impl Parser {
    pub fn parse(src: &str) -> Result<Workflow, String> {
        let toks = Lexer::new(src).tokenize()?;
        let mut p = Parser { toks, i: 0 };
        let wf = p.parse_workflow()?;
        validate(&wf)?;
        Ok(wf)
    }

    fn peek(&self) -> &Tok {
        &self.toks[self.i].tok
    }

    fn line(&self) -> usize {
        self.toks[self.i].line
    }

    fn bump(&mut self) -> Tok {
        let t = self.toks[self.i].tok.clone();
        if !matches!(t, Tok::Eof) {
            self.i += 1;
        }
        t
    }

    fn at_eof(&self) -> bool {
        matches!(self.peek(), Tok::Eof)
    }

    fn is_punct(&self, p: &str) -> bool {
        matches!(self.peek(), Tok::Punct(x) if x == p)
    }

    fn is_ident(&self, name: &str) -> bool {
        matches!(self.peek(), Tok::Ident(x) if x == name)
    }

    fn skip_seps(&mut self) {
        while matches!(self.peek(), Tok::Punct(p) if p == "\n" || p == ";") {
            self.i += 1;
        }
    }

    fn expect_punct(&mut self, p: &str) -> Result<(), String> {
        if self.is_punct(p) {
            self.i += 1;
            Ok(())
        } else {
            Err(format!("line {}: expected '{}', got {:?}", self.line(), p, self.peek()))
        }
    }

    fn expect_ident(&mut self) -> Result<String, String> {
        match self.peek().clone() {
            Tok::Ident(w) => {
                self.i += 1;
                Ok(w)
            }
            other => Err(format!("line {}: expected identifier, got {:?}", self.line(), other)),
        }
    }

    fn expect_str(&mut self, what: &str) -> Result<String, String> {
        match self.peek().clone() {
            Tok::Str(s) => {
                self.i += 1;
                Ok(s)
            }
            other => Err(format!("line {}: expected {} string, got {:?}", self.line(), what, other)),
        }
    }

    fn parse_workflow(&mut self) -> Result<Workflow, String> {
        self.skip_seps();
        let kw = self.expect_ident()?;
        if kw != "workflow" {
            return Err(format!("line {}: expected 'workflow', got '{}'", self.line(), kw));
        }
        let name = self.expect_str("workflow name")?;
        self.skip_seps();
        self.expect_punct("{")?;
        let mut inputs: Vec<InputDef> = Vec::new();
        let mut nodes: Vec<NodeDef> = Vec::new();
        let mut edges: Vec<EdgeDef> = Vec::new();
        let mut defaults: BTreeMap<String, Lit> = BTreeMap::new();
        loop {
            self.skip_seps();
            if self.is_punct("}") {
                self.bump();
                break;
            }
            if self.at_eof() {
                return Err("unexpected end of file: missing closing '}'".into());
            }
            let stmt_line = self.line();
            let kw = self.expect_ident()?;
            match kw.as_str() {
                "input" => {
                    let name = self.expect_ident()?;
                    let mut default = None;
                    if self.is_punct("=") {
                        self.bump();
                        default = Some(self.expect_str("input default")?);
                    }
                    inputs.push(InputDef { name, default });
                }
                "node" => {
                    let id = self.expect_ident()?;
                    self.skip_seps();
                    self.expect_punct("{")?;
                    let mut attrs: BTreeMap<String, Lit> = BTreeMap::new();
                    loop {
                        self.skip_seps();
                        if self.is_punct("}") {
                            self.bump();
                            break;
                        }
                        if self.at_eof() {
                            return Err(format!("line {}: node '{}' missing closing '}}'", stmt_line, id));
                        }
                        let key_line = self.line();
                        let key = self.expect_ident()?;
                        if key == "inputs" && self.is_punct("{") {
                            if attrs.contains_key("inputs") {
                                return Err(format!("line {key_line}: node '{id}' duplicate inputs block"));
                            }
                            let map = self.parse_inputs_block(&id, key_line)?;
                            attrs.insert("inputs".into(), Lit::Map(map));
                            continue;
                        }
                        let val = match self.bump() {
                            Tok::Str(s) => Lit::Str(s),
                            Tok::Num(n) => {
                                // `timeout 30s` / `backoff 500ms`: number + unit on the same line.
                                let unit_lit = match (self.toks.get(self.i), self.toks.get(self.i - 1)) {
                                    (Some(next), Some(prev))
                                        if next.line == prev.line
                                            && matches!(&next.tok, Tok::Ident(u) if u == "ms" || u == "s" || u == "m" || u == "h") =>
                                    {
                                        let Tok::Ident(u) = next.tok.clone() else { unreachable!() };
                                        self.i += 1;
                                        Some(format!("{}{}", n, u))
                                    }
                                    _ => None,
                                };
                                match unit_lit {
                                    Some(s) => Lit::Str(s),
                                    None => Lit::Num(n),
                                }
                            }
                            Tok::Ident(w) if w == "true" => Lit::Bool(true),
                            Tok::Ident(w) if w == "false" => Lit::Bool(false),
                            Tok::Ident(w) => Lit::Str(w),
                            other => {
                                return Err(format!(
                                    "line {}: attribute '{}' expects a value, got {:?}",
                                    key_line, key, other
                                ))
                            }
                        };
                        attrs.insert(key, val);
                    }
                    nodes.push(NodeDef { id, attrs, line: stmt_line });
                }
                "default" => {
                    // `default provider "ollama"` / `default model "qwen3:8b"`:
                    // fill every node that does not set the attribute itself.
                    let key = self.expect_ident()?;
                    let val = match self.bump() {
                        Tok::Str(v) => Lit::Str(v),
                        Tok::Num(n) => Lit::Num(n),
                        Tok::Ident(w) if w == "true" => Lit::Bool(true),
                        Tok::Ident(w) if w == "false" => Lit::Bool(false),
                        Tok::Ident(w) => Lit::Str(w),
                        other => {
                            return Err(format!(
                                "line {}: default '{}' expects a value, got {:?}",
                                stmt_line, key, other
                            ))
                        }
                    };
                    defaults.insert(key, val);
                }
                "edge" => {
                    let from = self.expect_ident()?;
                    self.skip_seps_no_block();
                    if !self.is_punct("->") {
                        return Err(format!("line {}: expected '->' after '{}'", self.line(), from));
                    }
                    self.bump();
                    let to = self.expect_ident()?;
                    let mut guard = None;
                    let mut otherwise = false;
                    self.skip_seps_no_block();
                    if self.is_ident("when") {
                        self.bump();
                        guard = Some(self.parse_expr()?);
                    } else if self.is_ident("otherwise") {
                        self.bump();
                        otherwise = true;
                    }
                    edges.push(EdgeDef { from, to, guard, otherwise, line: stmt_line });
                }
                other => {
                    return Err(format!("line {}: unknown statement '{}'", stmt_line, other));
                }
            }
        }
        self.skip_seps();
        if !self.at_eof() {
            return Err(format!("line {}: unexpected token after workflow", self.line()));
        }
        if !defaults.is_empty() {
            for node in nodes.iter_mut() {
                for (key, val) in defaults.iter() {
                    node.attrs.entry(key.clone()).or_insert_with(|| val.clone());
                }
            }
        }
        Ok(Workflow { name, inputs, nodes, edges })
    }

    /// Parse the `{ key [=] value ... }` block after the `inputs` attribute
    /// name. The caller has consumed `inputs` and the current token is `{`.
    fn parse_inputs_block(&mut self, node_id: &str, key_line: usize) -> Result<BTreeMap<String, Lit>, String> {
        self.bump(); // consume '{'
        let mut map: BTreeMap<String, Lit> = BTreeMap::new();
        loop {
            self.skip_seps();
            if self.is_punct("}") {
                self.bump();
                break;
            }
            if self.at_eof() {
                return Err(format!(
                    "line {key_line}: node '{node_id}' inputs missing closing '}}'"
                ));
            }
            let key = self.expect_ident().map_err(|e| {
                format!("line {key_line}: node '{node_id}' inputs: {e}")
            })?;
            if self.is_punct("=") {
                self.bump();
            }
            let value = match self.peek().clone() {
                Tok::Str(s) => {
                    self.bump();
                    Lit::Str(s)
                }
                Tok::Num(n) => {
                    self.bump();
                    Lit::Num(n)
                }
                Tok::Ident(w) if w == "true" => {
                    self.bump();
                    Lit::Bool(true)
                }
                Tok::Ident(w) if w == "false" => {
                    self.bump();
                    Lit::Bool(false)
                }
                Tok::Ident(w) => {
                    self.bump();
                    Lit::Str(w)
                }
                Tok::Punct(p) if p == "{" => {
                    return Err(format!(
                        "line {key_line}: node '{node_id}' inputs entry '{key}' cannot be nested"
                    ))
                }
                other => {
                    return Err(format!(
                        "line {key_line}: node '{node_id}' inputs entry '{key}' expects a string, number, true/false, or identifier, got {other:?}"
                    ))
                }
            };
            if map.contains_key(&key) {
                return Err(format!(
                    "line {key_line}: node '{node_id}' duplicate inputs key '{key}'"
                ));
            }
            map.insert(key, value);
        }
        Ok(map)
    }

    /// Used inside an edge statement: skip a same-line `;` but never a newline.
    fn skip_seps_no_block(&mut self) {
        while self.is_punct(";") {
            self.i += 1;
        }
    }

    // ---- expressions ----

    fn parse_expr(&mut self) -> Result<Expr, String> {
        self.parse_or()
    }

    fn eat_word(&mut self, word: &str) -> bool {
        if self.is_ident(word) {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn eat_punct(&mut self, p: &str) -> bool {
        if self.is_punct(p) {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn parse_or(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_and()?;
        loop {
            if self.eat_punct("||") || self.eat_word("or") {
                let right = self.parse_and()?;
                left = Expr::Bin(Box::new(left), Op::Or, Box::new(right));
            } else {
                break;
            }
        }
        Ok(left)
    }

    fn parse_and(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_cmp()?;
        loop {
            if self.eat_punct("&&") || self.eat_word("and") {
                let right = self.parse_cmp()?;
                left = Expr::Bin(Box::new(left), Op::And, Box::new(right));
            } else {
                break;
            }
        }
        Ok(left)
    }

    fn parse_cmp(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_add()?;
        loop {
            let op = match self.peek() {
                Tok::Punct(p) if p == "==" => Some(Op::Eq),
                Tok::Punct(p) if p == "!=" => Some(Op::Ne),
                Tok::Punct(p) if p == "<" => Some(Op::Lt),
                Tok::Punct(p) if p == "<=" => Some(Op::Le),
                Tok::Punct(p) if p == ">" => Some(Op::Gt),
                Tok::Punct(p) if p == ">=" => Some(Op::Ge),
                Tok::Ident(w) if w == "contains" => Some(Op::Contains),
                _ => None,
            };
            match op {
                Some(op) => {
                    self.bump();
                    let right = self.parse_add()?;
                    left = Expr::Bin(Box::new(left), op, Box::new(right));
                }
                None => break,
            }
        }
        Ok(left)
    }

    fn parse_add(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_unary()?;
        loop {
            if self.eat_punct("+") {
                let right = self.parse_unary()?;
                left = Expr::Bin(Box::new(left), Op::Add, Box::new(right));
            } else if self.eat_punct("-") {
                let right = self.parse_unary()?;
                left = Expr::Bin(Box::new(left), Op::Sub, Box::new(right));
            } else {
                break;
            }
        }
        Ok(left)
    }

    fn parse_unary(&mut self) -> Result<Expr, String> {
        if self.eat_punct("!") || self.eat_word("not") {
            return Ok(Expr::Not(Box::new(self.parse_unary()?)));
        }
        if self.eat_punct("-") {
            return Ok(Expr::Neg(Box::new(self.parse_unary()?)));
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Result<Expr, String> {
        match self.peek().clone() {
            Tok::Str(s) => {
                self.i += 1;
                Ok(Expr::Lit(Lit::Str(s)))
            }
            Tok::Num(n) => {
                self.i += 1;
                Ok(Expr::Lit(Lit::Num(n)))
            }
            Tok::Ident(w) => {
                self.i += 1;
                if w == "true" {
                    return Ok(Expr::Lit(Lit::Bool(true)));
                }
                if w == "false" {
                    return Ok(Expr::Lit(Lit::Bool(false)));
                }
                let mut path = vec![w];
                while self.is_punct(".") {
                    self.bump();
                    path.push(self.expect_ident()?);
                }
                Ok(Expr::Var(path))
            }
            Tok::Punct(p) if p == "(" => {
                self.i += 1;
                let e = self.parse_expr()?;
                self.skip_seps();
                self.expect_punct(")")?;
                Ok(e)
            }
            other => Err(format!("line {}: unexpected token in expression: {:?}", self.line(), other)),
        }
    }
}

/// Parse a standalone expression (used for `{expr}` prompt template slots).
pub fn parse_expression(src: &str) -> Result<Expr, String> {
    let toks = Lexer::new(src).tokenize()?;
    let mut p = Parser { toks, i: 0 };
    p.skip_seps();
    let e = p.parse_expr()?;
    p.skip_seps();
    if !p.at_eof() {
        return Err(format!("line {}: trailing tokens in expression", p.line()));
    }
    Ok(e)
}

pub fn validate(wf: &Workflow) -> Result<(), String> {
    let mut input_names: BTreeSet<&str> = BTreeSet::new();
    for input in &wf.inputs {
        if !input_names.insert(input.name.as_str()) {
            return Err(format!("duplicate input '{}'", input.name));
        }
    }
    let mut node_ids: BTreeSet<&str> = BTreeSet::new();
    for node in &wf.nodes {
        if node.id == "start" || node.id == "end" {
            return Err(format!("line {}: node id '{}' is reserved", node.line, node.id));
        }
        if !node_ids.insert(node.id.as_str()) {
            return Err(format!("line {}: duplicate node '{}'", node.line, node.id));
        }
        let kind = node.str_attr("kind").unwrap_or("agent");
        if kind != "agent" && kind != "workflow" && kind != "shell" {
            return Err(format!(
                "line {}: node '{}' has unknown kind '{}' (agent|workflow|shell)",
                node.line, node.id, kind
            ));
        }
        if kind == "workflow" {
            if node.str_attr("workflow").map(|s| s.trim().is_empty()).unwrap_or(true) {
                return Err(format!("line {}: workflow node '{}' needs a 'workflow \"path\"'", node.line, node.id));
            }
        } else if kind == "shell" {
            if node.str_attr("command").map(|s| s.trim().is_empty()).unwrap_or(true) {
                return Err(format!("line {}: shell node '{}' needs a 'command \"...\"'", node.line, node.id));
            }
            if let Some(machine) = node.str_attr("machine") {
                let ssh_host = if let Some(host) = machine.strip_prefix("ssh://") {
                    host.trim()
                } else if let Some(host) = machine.strip_prefix("ssh:") {
                    host.trim()
                } else {
                    ""
                };
                let ok = machine == "host" || machine == "wsl" || (!ssh_host.is_empty() && machine.starts_with("ssh:"));
                if !ok {
                    return Err(format!("line {}: node '{}' machine must be host|wsl|ssh:<host>", node.line, node.id));
                }
            }
        } else if node.prompt().trim().is_empty() {
            return Err(format!("line {}: node '{}' is missing prompt", node.line, node.id));
        }
        if let Some(inputs) = node.attrs.get("inputs") {
            if kind != "workflow" {
                return Err(format!(
                    "line {}: node '{}' inputs is only allowed on kind \"workflow\" nodes",
                    node.line, node.id
                ));
            }
            match inputs {
                Lit::Map(map) => {
                    for (key, value) in map {
                        if !matches!(value, Lit::Str(_) | Lit::Num(_) | Lit::Bool(_)) {
                            return Err(format!(
                                "line {}: node '{}' inputs entry '{}' cannot be nested",
                                node.line, node.id, key
                            ));
                        }
                    }
                }
                _ => {
                    return Err(format!(
                        "line {}: node '{}' inputs must be a block {{ key value ... }}",
                        node.line, node.id
                    ))
                }
            }
        }
        if let Some(output) = node.attrs.get("output") {
            if kind != "workflow" {
                return Err(format!(
                    "line {}: node '{}' output is only allowed on kind \"workflow\" nodes",
                    node.line, node.id
                ));
            }
            if !matches!(output, Lit::Str(s) if !s.trim().is_empty()) {
                return Err(format!(
                    "line {}: node '{}' output must be a non-empty string",
                    node.line, node.id
                ));
            }
        }
        if let Some(join) = node.str_attr("join") {
            if join != "any" && join != "all" {
                return Err(format!("line {}: node '{}' join must be any|all", node.line, node.id));
            }
        }
        if let Some(retry) = node.attrs.get("retry") {
            match retry.as_f64() {
                Some(n) if n >= 0.0 && n.fract() == 0.0 => {}
                _ => return Err(format!("line {}: node '{}' retry must be a non-negative integer", node.line, node.id)),
            }
        }
        if let Some(budget) = node.attrs.get("budget") {
            match budget.as_f64() {
                Some(n) if n >= 0.0 => {}
                _ => return Err(format!("line {}: node '{}' budget must be a non-negative number", node.line, node.id)),
            }
        }
        if let Some(temp) = node.attrs.get("temperature") {
            match temp.as_f64() {
                Some(n) if (0.0..=2.0).contains(&n) => {}
                _ => return Err(format!("line {}: node '{}' temperature must be 0..2", node.line, node.id)),
            }
        }
    }
    let mut otherwise_seen: BTreeSet<&str> = BTreeSet::new();
    let mut start_edges = 0usize;
    for edge in &wf.edges {
        let from_ok = edge.from == "start" || node_ids.contains(edge.from.as_str());
        if !from_ok {
            return Err(format!("line {}: edge from unknown node '{}'", edge.line, edge.from));
        }
        if edge.to == "start" || (edge.to != "end" && !node_ids.contains(edge.to.as_str())) {
            return Err(format!("line {}: edge to unknown node '{}'", edge.line, edge.to));
        }
        if edge.from == "start" {
            start_edges += 1;
        }
        if edge.otherwise {
            if !otherwise_seen.insert(edge.from.as_str()) {
                return Err(format!("line {}: node '{}' has more than one otherwise edge", edge.line, edge.from));
            }
            if edge.from != "start" {
                let has_when = wf
                    .edges
                    .iter()
                    .any(|e| e.from == edge.from && e.guard.is_some());
                if !has_when {
                    return Err(format!(
                        "line {}: 'otherwise' on '{}' needs at least one 'when' edge from the same node",
                        edge.line, edge.from
                    ));
                }
            }
        }
    }
    if start_edges == 0 {
        return Err("workflow has no edge from start (add e.g. 'edge start -> first')".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"
workflow "demo" {
  input brief = "default brief"

  node research {
    model "deepseek/deepseek-chat"
    temperature 0.6
    reasoning "high"
    retry 2
    prompt """
      调研 {input.brief}
      第二行
    """
  }

  node review {
    prompt "审查 {research.output}"
  }

  edge start -> research
  edge research -> review when research.ok && research.runs > 0
  edge research -> research otherwise
  edge review -> end
}
"#;

    #[test]
    fn parses_sample() {
        let wf = Parser::parse(SAMPLE).unwrap();
        assert_eq!(wf.name, "demo");
        assert_eq!(wf.inputs.len(), 1);
        assert_eq!(wf.nodes.len(), 2);
        assert_eq!(wf.edges.len(), 4);
        let research = wf.node("research").unwrap();
        assert_eq!(research.retry_limit(), 2);
        assert!(research.prompt().contains("调研 {input.brief}"));
        let g = wf.edges[1].guard.as_ref().unwrap();
        assert_eq!(g.to_text(), "(research.ok && (research.runs > 0))");
    }

    #[test]
    fn defaults_fill_missing_node_attrs() {
        let src = r#"
workflow "local" {
  default provider "ollama"
  default model "qwen3:8b"
  node a { prompt "hi" }
  node b { provider "llamacpp" prompt "yo" }
  edge start -> a
  edge a -> b
  edge b -> end
}
"#;
        let wf = Parser::parse(src).unwrap();
        let a = wf.node("a").unwrap();
        assert_eq!(a.str_attr("provider"), Some("ollama"));
        assert_eq!(a.str_attr("model"), Some("qwen3:8b"));
        let b = wf.node("b").unwrap();
        assert_eq!(b.str_attr("provider"), Some("llamacpp"));
        assert_eq!(b.str_attr("model"), Some("qwen3:8b"));
    }

    #[test]
    fn rejects_unknown_edge_target() {
        let err = Parser::parse("workflow \"x\" {\n edge start -> ghost\n}").unwrap_err();
        assert!(err.contains("unknown node"));
    }

    #[test]
    fn rejects_missing_prompt() {
        let err = Parser::parse("workflow \"x\" {\n node a { model \"m\" }\n edge start -> a\n}").unwrap_err();
        assert!(err.contains("missing prompt"));
    }

    #[test]
    fn rejects_otherwise_without_when() {
        let err = Parser::parse("workflow \"x\" {\n node a { prompt \"p\" }\n edge start -> a\n edge a -> end otherwise\n}").unwrap_err();
        assert!(err.contains("otherwise"));
    }

    #[test]
    fn accepts_ssh_machine_and_rejects_empty_host() {
        let src = r#"
workflow "remote" {
  node probe {
    kind "shell"
    machine "ssh:gpu-box"
    command "nvidia-smi"
  }
  edge start -> probe
  edge probe -> end
}
"#;
        let wf = Parser::parse(src).unwrap();
        assert_eq!(wf.node("probe").unwrap().str_attr("machine"), Some("ssh:gpu-box"));

        let empty = r#"
workflow "bad" {
  node probe {
    kind "shell"
    machine "ssh:"
    command "ls"
  }
  edge start -> probe
}
"#;
        let err = Parser::parse(empty).unwrap_err();
        assert!(err.contains("machine must be host|wsl|ssh:<host>"));
    }

    fn workflow_node_with_inputs(inputs: &str) -> String {
        format!(
            r#"
workflow "parent" {{
  node sub {{
    kind "workflow"
    workflow "sub.vcwf"
    inputs {inputs}
  }}
  edge start -> sub
  edge sub -> end
}}
"#
        )
    }

    #[test]
    fn parses_workflow_inputs_block() {
        let src = r#"
workflow "parent" {
  node sub {
    kind "workflow"
    workflow "sub.vcwf"
    output "summary"
    inputs { a "x"; b = 2; c true; d ident
      e "multi" }
  }
  edge start -> sub
  edge sub -> end
}
"#;
        let wf = Parser::parse(src).unwrap();
        let node = wf.node("sub").unwrap();
        assert_eq!(node.str_attr("output"), Some("summary"));
        match node.attrs.get("inputs") {
            Some(Lit::Map(map)) => {
                assert_eq!(map.len(), 5);
                assert_eq!(map.get("a"), Some(&Lit::Str("x".into())));
                assert_eq!(map.get("b"), Some(&Lit::Num(2.0)));
                assert_eq!(map.get("c"), Some(&Lit::Bool(true)));
                assert_eq!(map.get("d"), Some(&Lit::Str("ident".into())));
                assert_eq!(map.get("e"), Some(&Lit::Str("multi".into())));
            }
            other => panic!("expected inputs map, got {:?}", other),
        }
    }

    #[test]
    fn rejects_duplicate_inputs_key() {
        let err = Parser::parse(&workflow_node_with_inputs(r#"{ a "x"; a "y" }"#)).unwrap_err();
        assert!(err.contains("node 'sub'"), "{}", err);
        assert!(err.contains("duplicate inputs key 'a'"), "{}", err);
    }

    #[test]
    fn rejects_nested_inputs_entry() {
        let err = Parser::parse(&workflow_node_with_inputs(r#"{ a { b "c" } }"#)).unwrap_err();
        assert!(err.contains("node 'sub'"), "{}", err);
        assert!(err.contains("entry 'a' cannot be nested"), "{}", err);
    }

    #[test]
    fn rejects_inputs_missing_closing_brace() {
        let src = r#"
workflow "parent" {
  node sub {
    kind "workflow"
    workflow "sub.vcwf"
    inputs { a "x"
"#;
        let err = Parser::parse(src).unwrap_err();
        assert!(err.contains("node 'sub'"), "{}", err);
        assert!(err.contains("inputs missing closing '}'"), "{}", err);
    }

    #[test]
    fn rejects_duplicate_inputs_block() {
        let src = r#"
workflow "parent" {
  node sub {
    kind "workflow"
    workflow "sub.vcwf"
    inputs { a "x" }
    inputs { b "y" }
  }
  edge start -> sub
  edge sub -> end
}
"#;
        let err = Parser::parse(src).unwrap_err();
        assert!(err.contains("line"), "{}", err);
        assert!(err.contains("node 'sub' duplicate inputs block"), "{}", err);
    }

    #[test]
    fn rejects_inputs_on_non_workflow_node() {
        let src = r#"
workflow "parent" {
  node a {
    prompt "hi"
    inputs { x "y" }
  }
  edge start -> a
  edge a -> end
}
"#;
        let err = Parser::parse(src).unwrap_err();
        assert!(err.contains("node 'a'"), "{}", err);
        assert!(err.contains("inputs is only allowed on kind \"workflow\" nodes"), "{}", err);
    }

    #[test]
    fn rejects_inputs_that_is_not_a_block() {
        let src = r#"
workflow "parent" {
  node sub {
    kind "workflow"
    workflow "sub.vcwf"
    inputs "x"
  }
  edge start -> sub
  edge sub -> end
}
"#;
        let err = Parser::parse(src).unwrap_err();
        assert!(err.contains("node 'sub'"), "{}", err);
        assert!(err.contains("inputs must be a block"), "{}", err);
    }

    #[test]
    fn rejects_bad_workflow_output() {
        let empty = r#"
workflow "parent" {
  node sub {
    kind "workflow"
    workflow "sub.vcwf"
    output "   "
  }
  edge start -> sub
  edge sub -> end
}
"#;
        let err = Parser::parse(empty).unwrap_err();
        assert!(err.contains("node 'sub'"), "{}", err);
        assert!(err.contains("output must be a non-empty string"), "{}", err);

        let non_string = r#"
workflow "parent" {
  node sub {
    kind "workflow"
    workflow "sub.vcwf"
    output 3
  }
  edge start -> sub
  edge sub -> end
}
"#;
        let err = Parser::parse(non_string).unwrap_err();
        assert!(err.contains("node 'sub'"), "{}", err);
        assert!(err.contains("output must be a non-empty string"), "{}", err);

        let non_workflow = r#"
workflow "parent" {
  node a {
    prompt "hi"
    output "x"
  }
  edge start -> a
  edge a -> end
}
"#;
        let err = Parser::parse(non_workflow).unwrap_err();
        assert!(err.contains("node 'a'"), "{}", err);
        assert!(err.contains("output is only allowed on kind \"workflow\" nodes"), "{}", err);
    }

    #[test]
    fn validates_nested_inputs_on_hand_built_workflow() {
        let mut attrs = BTreeMap::new();
        attrs.insert("kind".into(), Lit::Str("workflow".into()));
        attrs.insert("workflow".into(), Lit::Str("sub.vcwf".into()));
        let mut inner = BTreeMap::new();
        inner.insert("x".into(), Lit::Str("y".into()));
        let mut map = BTreeMap::new();
        map.insert("outer".into(), Lit::Map(inner));
        attrs.insert("inputs".into(), Lit::Map(map));
        let wf = Workflow {
            name: "parent".into(),
            inputs: Vec::new(),
            nodes: vec![NodeDef { id: "sub".into(), attrs, line: 7 }],
            edges: vec![
                EdgeDef { from: "start".into(), to: "sub".into(), guard: None, otherwise: false, line: 8 },
                EdgeDef { from: "sub".into(), to: "end".into(), guard: None, otherwise: false, line: 9 },
            ],
        };
        let err = validate(&wf).unwrap_err();
        assert!(err.contains("line 7: node 'sub' inputs entry 'outer' cannot be nested"), "{}", err);
    }
}
