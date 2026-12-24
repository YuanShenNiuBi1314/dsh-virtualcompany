// vcflow lexer — a small language for workflow graphs.

#[derive(Debug, Clone, PartialEq)]
pub enum Tok {
    Ident(String),
    Str(String),
    Num(f64),
    Punct(String),
    Eof,
}

#[derive(Debug, Clone)]
pub struct Token {
    pub tok: Tok,
    pub line: usize,
}

pub struct Lexer {
    chars: Vec<char>,
    pos: usize,
    line: usize,
}

impl Lexer {
    pub fn new(src: &str) -> Self {
        Lexer { chars: src.chars().collect(), pos: 0, line: 1 }
    }

    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }

    fn peek_at(&self, n: usize) -> Option<char> {
        self.chars.get(self.pos + n).copied()
    }

    fn bump(&mut self) -> Option<char> {
        let c = self.peek();
        if let Some(ch) = c {
            self.pos += 1;
            if ch == '\n' {
                self.line += 1;
            }
        }
        c
    }

    pub fn tokenize(mut self) -> Result<Vec<Token>, String> {
        let mut out: Vec<Token> = Vec::new();
        loop {
            // Whitespace and comments.
            loop {
                match self.peek() {
                    Some(c) if c == ' ' || c == '\t' || c == '\r' => {
                        self.bump();
                    }
                    Some('#') => {
                        while let Some(ch) = self.bump() {
                            if ch == '\n' {
                                break;
                            }
                        }
                    }
                    Some('/') if self.peek_at(1) == Some('/') => {
                        while let Some(ch) = self.bump() {
                            if ch == '\n' {
                                break;
                            }
                        }
                    }
                    _ => break,
                }
            }
            let line = self.line;
            let c = match self.peek() {
                None => {
                    out.push(Token { tok: Tok::Eof, line });
                    break;
                }
                Some(c) => c,
            };
            if c == '\n' {
                self.bump();
                out.push(Token { tok: Tok::Punct("\n".into()), line });
                continue;
            }
            if c == '"' {
                if self.peek_at(1) == Some('"') && self.peek_at(2) == Some('"') {
                    self.bump();
                    self.bump();
                    self.bump();
                    let mut s = String::new();
                    let mut first = true;
                    loop {
                        if self.peek().is_none() {
                            return Err(format!("line {}: unterminated triple-quoted string", line));
                        }
                        if self.peek() == Some('"')
                            && self.peek_at(1) == Some('"')
                            && self.peek_at(2) == Some('"')
                        {
                            self.bump();
                            self.bump();
                            self.bump();
                            break;
                        }
                        let ch = self.bump().unwrap();
                        if first && ch == '\n' {
                            first = false;
                            continue;
                        }
                        first = false;
                        s.push(ch);
                    }
                    out.push(Token { tok: Tok::Str(s), line });
                    continue;
                }
                self.bump();
                let mut s = String::new();
                loop {
                    match self.bump() {
                        None => return Err(format!("line {}: unterminated string", line)),
                        Some('"') => break,
                        Some('\n') => return Err(format!("line {}: newline inside string", line)),
                        Some('\\') => match self.bump() {
                            Some('n') => s.push('\n'),
                            Some('t') => s.push('\t'),
                            Some('r') => s.push('\r'),
                            Some('"') => s.push('"'),
                            Some('\\') => s.push('\\'),
                            Some('0') => s.push('\0'),
                            Some(other) => {
                                s.push('\\');
                                s.push(other);
                            }
                            None => return Err(format!("line {}: unterminated escape", line)),
                        },
                        Some(other) => s.push(other),
                    }
                }
                out.push(Token { tok: Tok::Str(s), line });
                continue;
            }
            if c.is_ascii_digit()
                || (c == '.' && self.peek_at(1).map(|d| d.is_ascii_digit()).unwrap_or(false))
            {
                let mut s = String::new();
                loop {
                    match self.peek() {
                        Some(d) if d.is_ascii_digit() => {
                            s.push(d);
                            self.bump();
                        }
                        Some('.') if self.peek_at(1).map(|d| d.is_ascii_digit()).unwrap_or(false) => {
                            s.push('.');
                            self.bump();
                        }
                        _ => break,
                    }
                }
                let n: f64 = s
                    .parse()
                    .map_err(|_| format!("line {}: bad number '{}'", line, s))?;
                out.push(Token { tok: Tok::Num(n), line });
                continue;
            }
            if c.is_alphabetic() || c == '_' {
                let mut s = String::new();
                loop {
                    match self.peek() {
                        Some(ch) if ch.is_alphanumeric() || ch == '_' => {
                            s.push(ch);
                            self.bump();
                        }
                        _ => break,
                    }
                }
                out.push(Token { tok: Tok::Ident(s), line });
                continue;
            }
            // Punctuation.
            let two: String = [Some(c), self.peek_at(1)]
                .into_iter()
                .flatten()
                .collect();
            if ["->", "==", "!=", "<=", ">=", "&&", "||"].contains(&two.as_str()) {
                self.bump();
                self.bump();
                out.push(Token { tok: Tok::Punct(two), line });
                continue;
            }
            if "{}()[],;:.-+*/=<>!".contains(c) {
                self.bump();
                out.push(Token { tok: Tok::Punct(c.to_string()), line });
                continue;
            }
            return Err(format!("line {}: unexpected character '{}'", line, c));
        }
        Ok(out)
    }
}
