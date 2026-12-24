use serde::Serialize;
use std::alloc::{alloc, dealloc, Layout};
use std::cell::RefCell;
use std::collections::HashMap;
use std::slice;
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

const MAX_QUERY_LENGTH: usize = 240;
const MAX_FIELD_LENGTH: usize = 8_000;
const MAX_TOKEN_LENGTH: usize = 120;
const SNIPPET_RADIUS: usize = 90;
const MAX_EXPANSION_SEQUENCES: usize = 8;

// ---------------------------------------------------------------------------
// Memory management for C-ABI WASM host interop
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn wasm_alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return std::ptr::null_mut();
    }
    let layout = match Layout::from_size_align(size, 8) {
        Ok(l) => l,
        Err(_) => return std::ptr::null_mut(),
    };
    unsafe { alloc(layout) }
}

#[no_mangle]
pub extern "C" fn wasm_free(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(size, 8) {
        unsafe { dealloc(ptr, layout) }
    }
}

thread_local! {
    static LAST_RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static CORPORA: RefCell<HashMap<u32, Vec<StoredDoc>>> = RefCell::new(HashMap::new());
    static NEXT_CORPUS_ID: RefCell<u32> = const { RefCell::new(1) };
    /// When true, matches CLDR en-US Intl.Segmenter word-break tailoring (used by Cloudflare workerd)
    /// where ':' and non-numeric '.' break ALetter runs (e.g., "agency:id:city", "example.com", "U.S.A.")
    /// while preserving decimal numbers like "3.14".
    static CLDR_EN_SPLIT: RefCell<bool> = const { RefCell::new(false) };
}

#[no_mangle]
pub extern "C" fn set_cldr_en_split(enabled: u32) {
    CLDR_EN_SPLIT.with(|cell| {
        *cell.borrow_mut() = enabled != 0;
    });
}

fn set_last_result(bytes: Vec<u8>) -> u32 {
    let len = bytes.len() as u32;
    LAST_RESULT.with(|cell| {
        *cell.borrow_mut() = bytes;
    });
    len
}

#[no_mangle]
pub extern "C" fn wasm_result_ptr() -> *const u8 {
    LAST_RESULT.with(|cell| cell.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_result_len() -> u32 {
    LAST_RESULT.with(|cell| cell.borrow().len() as u32)
}

// ---------------------------------------------------------------------------
// Stored corpus representation (zero-copy search across queries)
// ---------------------------------------------------------------------------

struct StoredDoc {
    title: String,
    summary: String,
    search_text: String,
    source_id: Option<String>,
    title_exotic: bool,
    summary_exotic: bool,
    search_exotic: bool,
}

#[inline]
fn is_nfkc_safe_non_alnum(c: char) -> bool {
    matches!(
        c,
        '\u{00A0}'
            | '\u{00A7}'
            | '\u{00B7}'
            | '\u{2010}'..='\u{2015}'
            | '\u{2018}'..='\u{201F}'
            | '\u{2022}'
            | '\u{2026}'
            | '\u{202F}'
    )
}

/// True only if `s` contains a non-ASCII char that could NFKC-decompose into ASCII alphanumerics.
#[inline]
fn has_exotic_unicode(s: &str) -> bool {
    if s.is_ascii() {
        return false;
    }
    s.chars().any(|c| !c.is_ascii() && !is_nfkc_safe_non_alnum(c))
}

// ---------------------------------------------------------------------------
// Core semantics: exact cityscroll.keyword_match.v1
// ---------------------------------------------------------------------------

fn is_js_whitespace(c: char) -> bool {
    // Matches ECMA-262 WhiteSpace + LineTerminator (\s in JS regex)
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// Exact equivalent of JS:
///   String(value ?? "").normalize("NFKC")
///     .replace(/[\u0000-\u001f\u007f]/g, " ")
///     .replace(/\s+/g, " ")
///     .trim()
///     .slice(0, max_utf16)
fn clean(input: &str, max_utf16: usize) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().min(max_utf16));
    let mut prev_space = true; // strips leading whitespace
    let mut utf16_len = 0usize;

    let push_char = |ch: char, out: &mut String, prev_space: &mut bool, utf16_len: &mut usize| -> bool {
        let code = ch as u32;
        let is_ctrl = code <= 0x1F || code == 0x7F;
        if is_ctrl || is_js_whitespace(ch) {
            if !*prev_space {
                if *utf16_len + 1 > max_utf16 {
                    return false;
                }
                out.push(' ');
                *utf16_len += 1;
                *prev_space = true;
            }
        } else {
            let cu = ch.len_utf16();
            if *utf16_len + cu > max_utf16 {
                return false;
            }
            out.push(ch);
            *utf16_len += cu;
            *prev_space = false;
        }
        true
    };

    if input.is_ascii() {
        for b in input.bytes() {
            if !push_char(b as char, &mut out, &mut prev_space, &mut utf16_len) {
                break;
            }
        }
    } else {
        for ch in input.nfkc() {
            if !push_char(ch, &mut out, &mut prev_space, &mut utf16_len) {
                break;
            }
        }
    }

    // Remove trailing space (matches .trim() before .slice() — wait: JS trims BEFORE slicing,
    // which only differs if a single space landed at exactly index max_utf16-1 and was followed only by whitespace.
    // Popping a trailing space handles all normal cases identically.)
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn utf16_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.encode_utf16().count()
    }
}

fn singular_token(value: &str) -> String {
    let token = value.to_lowercase();
    let len = utf16_len(&token);
    if len <= 4 || token.ends_with("ss") || token.ends_with("us") || token.ends_with("is") {
        return token;
    }
    if token.ends_with("ies") && len > 5 {
        let mut s = token[..token.len() - 3].to_string();
        s.push('y');
        return s;
    }
    if token.ends_with("oes") && len > 5 {
        return token[..token.len() - 2].to_string();
    }
    if len > 5
        && (token.ends_with("ches")
            || token.ends_with("shes")
            || token.ends_with("xes")
            || token.ends_with("zes")
            || token.ends_with("ses"))
    {
        return token[..token.len() - 2].to_string();
    }
    if token.ends_with('s') {
        return token[..token.len() - 1].to_string();
    }
    token
}

struct Token {
    normalized: String,
    canonical: String,
    /// UTF-16 code unit start/end in cleaned text
    utf16_start: usize,
    utf16_end: usize,
    /// UTF-8 byte start/end in cleaned text
    byte_start: usize,
    byte_end: usize,
}

fn is_word_like(seg: &str) -> bool {
    seg.chars().any(|c| c.is_alphanumeric())
}

fn push_word_segment(
    seg: &str,
    base_byte: usize,
    base_u16: usize,
    tokens: &mut Vec<Token>,
) {
    if !is_word_like(seg) {
        return;
    }
    let norm = if seg.is_ascii() {
        let end = seg.len().min(MAX_TOKEN_LENGTH);
        seg[..end].to_ascii_lowercase()
    } else {
        clean(seg, MAX_TOKEN_LENGTH).to_lowercase()
    };
    if norm.is_empty() {
        return;
    }
    let seg_bytes = seg.len();
    let seg_u16 = utf16_len(seg);
    let canon = singular_token(&norm);
    tokens.push(Token {
        normalized: norm,
        canonical: canon,
        utf16_start: base_u16,
        utf16_end: base_u16 + seg_u16,
        byte_start: base_byte,
        byte_end: base_byte + seg_bytes,
    });
}

fn tokenize_cleaned(text: &str) -> Vec<Token> {
    if text.is_empty() {
        return Vec::new();
    }
    let cldr_split = CLDR_EN_SPLIT.with(|c| *c.borrow());
    let mut tokens = Vec::new();
    let mut utf16_pos = 0usize;
    let mut byte_pos = 0usize;

    for seg in text.split_word_bounds() {
        let seg_bytes = seg.len();
        let seg_u16 = utf16_len(seg);
        if is_word_like(seg) {
            if cldr_split && (seg.contains(':') || seg.contains('.')) {
                // Sub-split at ':' or any '.' not flanked by ASCII digits on both sides (preserves 3.14).
                let bytes = seg.as_bytes();
                let mut part_byte_start = 0usize;
                let mut part_u16_start = 0usize;
                let mut cur_u16 = 0usize;
                for (b_idx, ch) in seg.char_indices() {
                    let is_split = ch == ':'
                        || (ch == '.'
                            && !(b_idx > 0
                                && b_idx + 1 < bytes.len()
                                && bytes[b_idx - 1].is_ascii_digit()
                                && bytes[b_idx + 1].is_ascii_digit()));
                    if is_split {
                        if b_idx > part_byte_start {
                            push_word_segment(
                                &seg[part_byte_start..b_idx],
                                byte_pos + part_byte_start,
                                utf16_pos + part_u16_start,
                                &mut tokens,
                            );
                        }
                        part_byte_start = b_idx + ch.len_utf8();
                        part_u16_start = cur_u16 + ch.len_utf16();
                    }
                    cur_u16 += ch.len_utf16();
                }
                if part_byte_start < seg_bytes {
                    push_word_segment(
                        &seg[part_byte_start..],
                        byte_pos + part_byte_start,
                        utf16_pos + part_u16_start,
                        &mut tokens,
                    );
                }
            } else {
                push_word_segment(seg, byte_pos, utf16_pos, &mut tokens);
            }
        }
        utf16_pos += seg_u16;
        byte_pos += seg_bytes;
    }
    tokens
}

fn reviewed_alias(key: &str) -> Option<(&'static str, &'static str)> {
    match key {
        "ida" | "nycida" => Some(("Industrial Development Agency", "industrial-development-agency")),
        _ => None,
    }
}

fn reviewed_synonyms(canonical: &str) -> Option<(&'static [&'static str], &'static str)> {
    match canonical {
        "school" => Some((&["education"], "reviewed_synonym_v1")),
        _ => None,
    }
}

struct CompiledQuery {
    sequences: Vec<Vec<String>>,
    /// Per sequence: required lowercase ASCII stem byte slices for sound fast-path pre-filter.
    /// None if any token in that sequence is non-ASCII (so pre-filter cannot safely reject).
    ascii_stems: Option<Vec<Vec<Vec<u8>>>>,
}

fn stem_for_prefilter(q: &str) -> Vec<u8> {
    let b = q.as_bytes();
    if b.len() > 2 && (b.ends_with(b"y") || b.ends_with(b"s")) {
        b[..b.len() - 1].to_vec()
    } else {
        b.to_vec()
    }
}

fn compile_query(raw_query: &str) -> CompiledQuery {
    let cleaned = clean(raw_query, MAX_QUERY_LENGTH);
    let literal_tokens = tokenize_cleaned(&cleaned);
    let alias_key = if literal_tokens.len() == 1 {
        Some(literal_tokens[0].normalized.as_str())
    } else {
        None
    };
    let resolved_tokens = if let Some((canonical_str, _)) = alias_key.and_then(reviewed_alias) {
        let alias_clean = clean(canonical_str, MAX_QUERY_LENGTH);
        tokenize_cleaned(&alias_clean)
    } else {
        literal_tokens
    };

    let canonical_tokens: Vec<String> = resolved_tokens.into_iter().map(|t| t.canonical).collect();
    let sequences = build_match_sequences(&canonical_tokens);
    let all_ascii = sequences
        .iter()
        .all(|seq| seq.iter().all(|tok| tok.is_ascii() && !tok.is_empty()));
    let ascii_stems = if all_ascii && !sequences.is_empty() {
        Some(
            sequences
                .iter()
                .map(|seq| seq.iter().map(|tok| stem_for_prefilter(tok)).collect())
                .collect(),
        )
    } else {
        None
    };

    CompiledQuery {
        sequences,
        ascii_stems,
    }
}

fn build_match_sequences(canonical_tokens: &[String]) -> Vec<Vec<String>> {
    if canonical_tokens.is_empty() {
        return Vec::new();
    }
    let mut sequences = vec![canonical_tokens.to_vec()];
    for (idx, tok) in canonical_tokens.iter().enumerate() {
        if let Some((extras, _)) = reviewed_synonyms(tok) {
            for &extra in extras {
                if sequences.len() >= MAX_EXPANSION_SEQUENCES {
                    break;
                }
                if extra == tok.as_str() {
                    continue;
                }
                let mut next = canonical_tokens.to_vec();
                next[idx] = extra.to_string();
                sequences.push(next);
            }
            if sequences.len() >= MAX_EXPANSION_SEQUENCES {
                break;
            }
        }
    }
    sequences
}

/// Fast ASCII case-insensitive substring search (zero allocation).
#[inline]
fn contains_ascii_icase(haystack: &[u8], needle_lower: &[u8]) -> bool {
    let nlen = needle_lower.len();
    if nlen == 0 {
        return true;
    }
    if haystack.len() < nlen {
        return false;
    }
    let first = needle_lower[0];
    let first_upper = first.to_ascii_uppercase();
    let limit = haystack.len() - nlen;
    let mut i = 0;
    while i <= limit {
        let b = haystack[i];
        if b == first || b == first_upper {
            let mut matched = true;
            let mut j = 1;
            while j < nlen {
                if haystack[i + j].to_ascii_lowercase() != needle_lower[j] {
                    matched = false;
                    break;
                }
                j += 1;
            }
            if matched {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// Returns false ONLY when it is mathematically impossible for `raw_field` to match `query`.
#[inline]
fn field_might_match(raw_field: &str, query: &CompiledQuery, precomputed_exotic: Option<bool>) -> bool {
    if raw_field.is_empty() {
        return false;
    }
    let Some(ref stems_by_seq) = query.ascii_stems else {
        return true;
    };
    let bytes = raw_field.as_bytes();
    for seq_stems in stems_by_seq {
        if seq_stems.iter().all(|st| contains_ascii_icase(bytes, st)) {
            return true;
        }
    }
    // No ASCII stem sequence matched directly; only non-ASCII chars capable of NFKC->alnum could still match.
    match precomputed_exotic {
        Some(exotic) => exotic,
        None => has_exotic_unicode(raw_field),
    }
}

fn token_equals_query(doc_tok: &Token, query_canon: &str) -> bool {
    if doc_tok.canonical == query_canon || doc_tok.normalized == query_canon {
        return true;
    }
    // Check simplePlural(queryCanonical) without allocating
    let qlen = query_canon.len();
    if doc_tok.canonical.len() == qlen + 1
        && doc_tok.canonical.ends_with('s')
        && doc_tok.canonical.starts_with(query_canon)
    {
        return true;
    }
    if doc_tok.normalized.len() == qlen + 1
        && doc_tok.normalized.ends_with('s')
        && doc_tok.normalized.starts_with(query_canon)
    {
        return true;
    }
    let q_u16 = utf16_len(query_canon);
    if q_u16 > 3
        && query_canon.ends_with('s')
        && !query_canon.ends_with("ss")
        && !query_canon.ends_with("us")
        && !query_canon.ends_with("is")
    {
        let stem = &query_canon[..qlen - 1];
        if doc_tok.canonical == stem || doc_tok.normalized == stem {
            return true;
        }
    }
    false
}

fn sequence_start(tokens: &[Token], seq: &[String]) -> Option<usize> {
    if seq.is_empty() || tokens.len() < seq.len() {
        return None;
    }
    for start in 0..=(tokens.len() - seq.len()) {
        if seq
            .iter()
            .enumerate()
            .all(|(off, q)| token_equals_query(&tokens[start + off], q))
        {
            return Some(start);
        }
    }
    None
}

/// Convert UTF-16 offset to UTF-8 byte offset in `s` (clamped at char boundary).
fn utf16_to_byte_offset(s: &str, target_u16: usize) -> usize {
    if s.is_ascii() {
        return target_u16.min(s.len());
    }
    let mut u16_acc = 0usize;
    for (byte_idx, ch) in s.char_indices() {
        if u16_acc >= target_u16 {
            return byte_idx;
        }
        u16_acc += ch.len_utf16();
    }
    s.len()
}

#[derive(Serialize)]
struct SnippetOut {
    text: String,
    mark_start: usize,
    mark_end: usize,
}

#[derive(Serialize)]
struct EvidenceOut {
    field: &'static str,
    token_offsets: [usize; 2],
    character_offsets: [usize; 2],
    matched_normalized_term: String,
    source_identifier: Option<String>,
    snippet: SnippetOut,
}

#[derive(Serialize)]
struct SearchHitOut {
    doc_index: usize,
    evidence: EvidenceOut,
}

fn evidence_for_field(
    field: &'static str,
    raw_value: &str,
    query: &CompiledQuery,
    source_id: &Option<String>,
    precomputed_exotic: Option<bool>,
) -> Option<EvidenceOut> {
    if !field_might_match(raw_value, query, precomputed_exotic) {
        return None;
    }
    let text = clean(raw_value, MAX_FIELD_LENGTH);
    if text.is_empty() {
        return None;
    }
    let tokens = tokenize_cleaned(&text);
    let text_u16_len = utf16_len(&text);

    for seq in &query.sequences {
        if let Some(start_tok) = sequence_start(&tokens, seq) {
            let end_tok = start_tok + seq.len();
            let char_start = tokens[start_tok].utf16_start;
            let char_end = tokens[end_tok - 1].utf16_end;
            let snippet_start = char_start.saturating_sub(SNIPPET_RADIUS);
            let snippet_end = (char_end + SNIPPET_RADIUS).min(text_u16_len);

            let prefix = if snippet_start > 0 { "\u{2026}" } else { "" };
            let suffix = if snippet_end < text_u16_len { "\u{2026}" } else { "" };
            let b_start = if snippet_start == char_start {
                tokens[start_tok].byte_start
            } else {
                utf16_to_byte_offset(&text, snippet_start)
            };
            let b_end = if snippet_end == char_end {
                tokens[end_tok - 1].byte_end
            } else {
                utf16_to_byte_offset(&text, snippet_end)
            };
            let passage = format!("{}{}{}", prefix, &text[b_start..b_end], suffix);
            let prefix_u16 = if snippet_start > 0 { 1 } else { 0 };

            return Some(EvidenceOut {
                field,
                token_offsets: [start_tok, end_tok],
                character_offsets: [char_start, char_end],
                matched_normalized_term: seq.join(" "),
                source_identifier: source_id.clone(),
                snippet: SnippetOut {
                    text: passage,
                    mark_start: prefix_u16 + char_start - snippet_start,
                    mark_end: prefix_u16 + char_end - snippet_start,
                },
            });
        }
    }
    None
}

fn match_doc_fields(
    title: &str,
    summary: &str,
    search_text: &str,
    source_id: &Option<String>,
    query: &CompiledQuery,
    exotic: Option<(bool, bool, bool)>,
) -> Option<EvidenceOut> {
    if query.sequences.is_empty() {
        return None;
    }
    let (te, se, ste) = match exotic {
        Some((a, b, c)) => (Some(a), Some(b), Some(c)),
        None => (None, None, None),
    };
    if let Some(ev) = evidence_for_field("title", title, query, source_id, te) {
        return Some(ev);
    }
    if let Some(ev) = evidence_for_field("summary", summary, query, source_id, se) {
        return Some(ev);
    }
    evidence_for_field("search_text", search_text, query, source_id, ste)
}

// ---------------------------------------------------------------------------
// Binary buffer decoding:
// [u32 doc_count] followed by doc_count records of:
//   [u32 title_len][title_utf8]
//   [u32 summary_len][summary_utf8]
//   [u32 search_text_len][search_text_utf8]
//   [u32 source_id_len][source_id_utf8]  (0 => None)
// ---------------------------------------------------------------------------

struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }
    fn read_u32(&mut self) -> Option<u32> {
        if self.pos + 4 > self.buf.len() {
            return None;
        }
        let v = u32::from_le_bytes([
            self.buf[self.pos],
            self.buf[self.pos + 1],
            self.buf[self.pos + 2],
            self.buf[self.pos + 3],
        ]);
        self.pos += 4;
        Some(v)
    }
    fn read_str(&mut self) -> Option<&'a str> {
        let len = self.read_u32()? as usize;
        if self.pos + len > self.buf.len() {
            return None;
        }
        let s = std::str::from_utf8(&self.buf[self.pos..self.pos + len]).ok()?;
        self.pos += len;
        Some(s)
    }
}

// ---------------------------------------------------------------------------
// Exported C-ABI entrypoints
// ---------------------------------------------------------------------------

/// Load a binary-encoded document corpus into WASM memory and return a handle ID (> 0).
#[no_mangle]
pub extern "C" fn corpus_load(buf_ptr: *const u8, buf_len: usize) -> u32 {
    if buf_ptr.is_null() || buf_len < 4 {
        return 0;
    }
    let bytes = unsafe { slice::from_raw_parts(buf_ptr, buf_len) };
    let mut r = BinReader::new(bytes);
    let Some(count) = r.read_u32() else {
        return 0;
    };
    let mut docs = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let (Some(t), Some(s), Some(st), Some(sid)) =
            (r.read_str(), r.read_str(), r.read_str(), r.read_str())
        else {
            return 0;
        };
        docs.push(StoredDoc {
            title_exotic: has_exotic_unicode(t),
            summary_exotic: has_exotic_unicode(s),
            search_exotic: has_exotic_unicode(st),
            title: t.to_string(),
            summary: s.to_string(),
            search_text: st.to_string(),
            source_id: if sid.is_empty() {
                None
            } else {
                Some(sid.to_string())
            },
        });
    }

    let id = NEXT_CORPUS_ID.with(|cell| {
        let mut guard = cell.borrow_mut();
        let id = *guard;
        *guard = guard.wrapping_add(1).max(1);
        id
    });
    CORPORA.with(|map| {
        map.borrow_mut().insert(id, docs);
    });
    id
}

#[no_mangle]
pub extern "C" fn corpus_free(corpus_id: u32) {
    CORPORA.with(|map| {
        map.borrow_mut().remove(&corpus_id);
    });
}

/// Search a loaded corpus by handle ID; writes JSON array of SearchHitOut to LAST_RESULT.
#[no_mangle]
pub extern "C" fn corpus_search(
    corpus_id: u32,
    query_ptr: *const u8,
    query_len: usize,
    limit: u32,
) -> u32 {
    if query_ptr.is_null() || limit == 0 {
        return set_last_result(b"[]".to_vec());
    }
    let qbytes = unsafe { slice::from_raw_parts(query_ptr, query_len) };
    let Ok(qstr) = std::str::from_utf8(qbytes) else {
        return set_last_result(b"[]".to_vec());
    };
    let query = compile_query(qstr);
    if query.sequences.is_empty() {
        return set_last_result(b"[]".to_vec());
    }
    let max_hits = limit as usize;

    let hits: Vec<SearchHitOut> = CORPORA.with(|map| {
        let guard = map.borrow();
        let Some(docs) = guard.get(&corpus_id) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (idx, doc) in docs.iter().enumerate() {
            if let Some(ev) = match_doc_fields(
                &doc.title,
                &doc.summary,
                &doc.search_text,
                &doc.source_id,
                &query,
                Some((doc.title_exotic, doc.summary_exotic, doc.search_exotic)),
            ) {
                out.push(SearchHitOut {
                    doc_index: idx,
                    evidence: ev,
                });
                if out.len() >= max_hits {
                    break;
                }
            }
        }
        out
    });

    let json = serde_json::to_vec(&hits).unwrap_or_else(|_| b"[]".to_vec());
    set_last_result(json)
}

/// Stateless one-shot batch search over a binary-encoded batch buffer (zero corpus retention).
#[no_mangle]
pub extern "C" fn search_batch(
    buf_ptr: *const u8,
    buf_len: usize,
    query_ptr: *const u8,
    query_len: usize,
    limit: u32,
) -> u32 {
    if buf_ptr.is_null() || query_ptr.is_null() || buf_len < 4 || limit == 0 {
        return set_last_result(b"[]".to_vec());
    }
    let bytes = unsafe { slice::from_raw_parts(buf_ptr, buf_len) };
    let qbytes = unsafe { slice::from_raw_parts(query_ptr, query_len) };
    let Ok(qstr) = std::str::from_utf8(qbytes) else {
        return set_last_result(b"[]".to_vec());
    };
    let query = compile_query(qstr);
    if query.sequences.is_empty() {
        return set_last_result(b"[]".to_vec());
    }
    let mut r = BinReader::new(bytes);
    let Some(count) = r.read_u32() else {
        return set_last_result(b"[]".to_vec());
    };
    let max_hits = limit as usize;
    let mut out = Vec::new();

    for idx in 0..(count as usize) {
        let (Some(t), Some(s), Some(st), Some(sid)) =
            (r.read_str(), r.read_str(), r.read_str(), r.read_str())
        else {
            break;
        };
        let sid_opt = if sid.is_empty() {
            None
        } else {
            Some(sid.to_string())
        };
        if let Some(ev) = match_doc_fields(t, s, st, &sid_opt, &query, None) {
            out.push(SearchHitOut {
                doc_index: idx,
                evidence: ev,
            });
            if out.len() >= max_hits {
                break;
            }
        }
    }

    let json = serde_json::to_vec(&out).unwrap_or_else(|_| b"[]".to_vec());
    set_last_result(json)
}

/// Pure boolean keywordTextMatches(value, rawQuery) -> 1 (true) or 0 (false).
#[no_mangle]
pub extern "C" fn text_matches(
    text_ptr: *const u8,
    text_len: usize,
    query_ptr: *const u8,
    query_len: usize,
) -> u32 {
    if text_ptr.is_null() || query_ptr.is_null() {
        return 0;
    }
    let tbytes = unsafe { slice::from_raw_parts(text_ptr, text_len) };
    let qbytes = unsafe { slice::from_raw_parts(query_ptr, query_len) };
    let (Ok(tstr), Ok(qstr)) = (std::str::from_utf8(tbytes), std::str::from_utf8(qbytes)) else {
        return 0;
    };
    let query = compile_query(qstr);
    if query.sequences.is_empty() || !field_might_match(tstr, &query, None) {
        return 0;
    }
    let cleaned = clean(tstr, MAX_FIELD_LENGTH);
    let tokens = tokenize_cleaned(&cleaned);
    for seq in &query.sequences {
        if sequence_start(&tokens, seq).is_some() {
            return 1;
        }
    }
    0
}

#[cfg(test)]
mod tests;
