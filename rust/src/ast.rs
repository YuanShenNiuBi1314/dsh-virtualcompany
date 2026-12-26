// vcflow AST and values.

use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq)]
pub enum Lit {
    Str(String),
    Num(f64),
    Bool(bool),
    Map(BTreeMap<String, Lit>),
}

impl Lit {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Lit::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Lit::Num(n) => Some(*n),
            Lit::Str(s) => s.trim().parse::<f64>().ok(),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Lit::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        match self {
            Lit::Str(s) => serde_json::Value::String(s.clone()),
            Lit::Num(n) => serde_json::json!(n),
            Lit::Bool(b) => serde_json::Value::Bool(*b),
            Lit::Map(m) => serde_json::Value::Object(
                m.iter().map(|(k, v)| (k.clone(), v.to_json())).collect(),
            ),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Op {
    And,
    Or,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Contains,
    Add,
    Sub,
}

impl Op {
    pub fn symbol(&self) -> &'static str {
        match self {
            Op::And => "&&",
            Op::Or => "||",
            Op::Eq => "==",
            Op::Ne => "!=",
            Op::Lt => "<",
            Op::Le => "<=",
            Op::Gt => ">",
            Op::Ge => ">=",
            Op::Contains => "contains",
            Op::Add => "+",
            Op::Sub => "-",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Expr {
    Lit(Lit),
    Var(Vec<String>),
    Not(Box<Expr>),
    Neg(Box<Expr>),
    Bin(Box<Expr>, Op, Box<Expr>),
}

impl Expr {
    /// Render back to source-ish text (used for display and round-trip tests).
    pub fn to_text(&self) -> String {
        match self {
            Expr::Lit(Lit::Str(s)) => format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"")),
            Expr::Lit(Lit::Num(n)) => {
                if n.fract() == 0.0 {
                    format!("{}", *n as i64)
                } else {
                    format!("{}", n)
                }
            }
            Expr::Lit(Lit::Bool(b)) => b.to_string(),
            Expr::Lit(Lit::Map(_)) => "{}".to_string(),
            Expr::Var(path) => path.join("."),
            Expr::Not(e) => format!("!({})", e.to_text()),
            Expr::Neg(e) => format!("-({})", e.to_text()),
            Expr::Bin(l, op, r) => format!("({} {} {})", l.to_text(), op.symbol(), r.to_text()),
        }
    }
}

#[derive(Debug, Clone)]
pub struct InputDef {
    pub name: String,
    pub default: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NodeDef {
    pub id: String,
    pub attrs: BTreeMap<String, Lit>,
    pub line: usize,
}

impl NodeDef {
    pub fn str_attr(&self, key: &str) -> Option<&str> {
        self.attrs.get(key).and_then(|v| v.as_str())
    }

    pub fn num_attr(&self, key: &str) -> Option<f64> {
        self.attrs.get(key).and_then(|v| v.as_f64())
    }

    pub fn bool_attr(&self, key: &str, default: bool) -> bool {
        self.attrs.get(key).and_then(|v| v.as_bool()).unwrap_or(default)
    }

    /// Seconds; accepts plain numbers or strings like "30s", "5m", "1h".
    pub fn duration_attr(&self, key: &str) -> f64 {
        match self.attrs.get(key) {
            Some(Lit::Num(n)) => *n,
            Some(Lit::Str(s)) => parse_duration(s).unwrap_or(0.0),
            _ => 0.0,
        }
    }

    pub fn prompt(&self) -> &str {
        self.str_attr("prompt").unwrap_or("")
    }

    pub fn retry_limit(&self) -> u32 {
        self.num_attr("retry")
            .map(|n| if n <= 0.0 { 0 } else { n as u32 })
            .unwrap_or(0)
    }

    pub fn join_mode(&self) -> &str {
        self.str_attr("join").unwrap_or("any")
    }
}

pub fn parse_duration(s: &str) -> Option<f64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    let (num, mult) = if let Some(v) = lower.strip_suffix("ms") {
        (v.trim(), 0.001)
    } else if let Some(v) = lower.strip_suffix('s') {
        (v.trim(), 1.0)
    } else if let Some(v) = lower.strip_suffix('m') {
        (v.trim(), 60.0)
    } else if let Some(v) = lower.strip_suffix('h') {
        (v.trim(), 3600.0)
    } else {
        (lower.as_str(), 1.0)
    };
    num.parse::<f64>().ok().map(|n| n * mult)
}

#[derive(Debug, Clone)]
pub struct EdgeDef {
    pub from: String,
    pub to: String,
    pub guard: Option<Expr>,
    pub otherwise: bool,
    pub line: usize,
}

#[derive(Debug, Clone)]
pub struct Workflow {
    pub name: String,
    pub inputs: Vec<InputDef>,
    pub nodes: Vec<NodeDef>,
    pub edges: Vec<EdgeDef>,
}

impl Workflow {
    pub fn node(&self, id: &str) -> Option<&NodeDef> {
        self.nodes.iter().find(|n| n.id == id)
    }
}
