//! Rust/WASM Strangler Fig core for CityScroll `entity_resolution`:
//! - `vendor_stem_v1` normalizer
//! - `token_v0` candidate blocking (`generate_candidates_indices`)
//! - `pair_features_v2` feature extraction (NFKD, authority keys, bounded Levenshtein,
//!   truncation, abbreviation matching, DBA extraction)
//! - `conventional_v2` deterministic pair scoring (`score_pairs_batch`, `block_and_score_records`)
//! - `sha256_hex` replacing pure-JS SHA-256

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::slice;
use unicode_normalization::UnicodeNormalization;

const FEATURES_VERSION: &str = "pair_features_v2";
const MATCHERS_VERSION: &str = "conventional_v2";

// ---------------------------------------------------------------------------
// WASM Linear-Memory FFI
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len);
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    unsafe {
        let _ = Vec::from_raw_parts(ptr, 0, len);
    }
}

fn pack_string(s: String) -> u64 {
    let mut bytes = s.into_bytes();
    bytes.shrink_to_fit();
    let ptr = bytes.as_mut_ptr() as u64;
    let len = bytes.len() as u64;
    std::mem::forget(bytes);
    (ptr << 32) | len
}

#[no_mangle]
pub extern "C" fn sha256_hex(ptr: *const u8, len: usize) -> u64 {
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    let digest = Sha256::digest(bytes);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = Vec::with_capacity(64);
    for &b in digest.as_slice() {
        out.push(HEX[(b >> 4) as usize]);
        out.push(HEX[(b & 0xf) as usize]);
    }
    pack_string(unsafe { String::from_utf8_unchecked(out) })
}

// ---------------------------------------------------------------------------
// Normalizers (`vendor_stem_v1`, `clean_surface`, `comparison_surface`)
// ---------------------------------------------------------------------------

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '<' {
            // Match JS `/<[^>]*>/g` -> only strip when a closing '>' exists!
            let mut look = chars.clone();
            let mut found_close = false;
            for lc in look.by_ref() {
                if lc == '>' {
                    found_close = true;
                    break;
                }
            }
            if found_close {
                while let Some(lc) = chars.next() {
                    if lc == '>' {
                        break;
                    }
                }
                out.push(' ');
            } else {
                out.push('<');
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn collapse_ws(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_ws = true;
    for ch in input.chars() {
        if ch.is_whitespace() {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

const VENDOR_SUFFIXES: [&str; 18] = [
    "INCORPORATED",
    "CORPORATION",
    "OF NEW YORK",
    "LIMITED",
    "COMPANY",
    "L.L.C",
    "OF NY",
    "PLLC",
    "CORP",
    "INC",
    "LLC",
    "LTD",
    "LLP",
    "P.C",
    "USA",
    "CO",
    "LP",
    "PC",
];

fn strip_trailing_vendor_suffix(s: &str) -> Option<&str> {
    let candidate = s.strip_suffix('.').unwrap_or(s);
    for suf in VENDOR_SUFFIXES {
        if let Some(prefix) = candidate.strip_suffix(suf) {
            if prefix.ends_with(char::is_whitespace) {
                return Some(prefix.trim_end());
            }
        }
    }
    None
}

pub fn vendor_stem(name: &str) -> String {
    let no_html = strip_html_tags(name);
    let upper = no_html.to_uppercase();
    let folded: String = upper
        .chars()
        .map(|c| match c {
            '.' | ',' | '\'' | '\u{2019}' | '&' => ' ',
            _ => c,
        })
        .collect();
    let mut s = collapse_ws(&folded);
    loop {
        if s.len() <= 3 {
            break;
        }
        match strip_trailing_vendor_suffix(&s) {
            Some(next) if next.len() != s.len() => {
                s = next.to_string();
                if s.len() <= 3 {
                    break;
                }
            }
            _ => break,
        }
    }
    s
}

fn clean_surface(name: &str) -> String {
    let no_html = strip_html_tags(name);
    let upper = no_html.to_uppercase();
    let folded: String = upper
        .chars()
        .map(|c| match c {
            '.' | ',' | '\'' | '\u{2019}' | '"' | '&' | '/' | '(' | ')' | '#' | ':' | ';'
            | '+' => ' ',
            _ => c,
        })
        .collect();
    collapse_ws(&folded)
}

fn comparison_surface(name: &str) -> String {
    let no_html = strip_html_tags(name);
    let mut buf = String::with_capacity(no_html.len() + 8);
    for ch in no_html.nfkd() {
        let code = ch as u32;
        if (0x0300..=0x036f).contains(&code) {
            continue;
        }
        if ch == '&' {
            buf.push_str(" AND ");
        } else if ch == '\'' || ch == '\u{2019}' {
            // drop apostrophes
        } else {
            for uc in ch.to_uppercase() {
                if uc.is_ascii_alphanumeric() {
                    buf.push(uc);
                } else {
                    buf.push(' ');
                }
            }
        }
    }
    collapse_ws(&buf)
}

// ---------------------------------------------------------------------------
// Token Blocker `token_v0`
// ---------------------------------------------------------------------------

fn is_blocker_stopword(t: &str) -> bool {
    matches!(
        t,
        "A" | "AN"
            | "AND"
            | "AT"
            | "BY"
            | "FOR"
            | "IN"
            | "OF"
            | "ON"
            | "OR"
            | "THE"
            | "TO"
            | "DEPT"
            | "DEPARTMENT"
            | "OFFICE"
            | "SERVICES"
            | "SERVICE"
            | "INC"
            | "LLC"
            | "CORP"
            | "COMPANY"
            | "CO"
            | "LTD"
            | "LIMITED"
            | "LP"
            | "LLP"
            | "PLLC"
            | "PC"
            | "USA"
    )
}

fn normalize_pin(pin: &str) -> String {
    let mut out = String::with_capacity(pin.len());
    for ch in pin.chars() {
        if ch.is_whitespace() || ch == '-' {
            continue;
        }
        for uc in ch.to_uppercase() {
            out.push(uc);
        }
    }
    out
}

fn collect_str_values(val: Option<&Value>, out: &mut Vec<String>) {
    let Some(v) = val else { return };
    match v {
        Value::Null => {}
        Value::String(s) => {
            if !s.is_empty() {
                out.push(s.clone());
            }
        }
        Value::Number(n) => out.push(n.to_string()),
        Value::Bool(b) => out.push(b.to_string()),
        Value::Array(arr) => {
            for item in arr {
                collect_str_values(Some(item), out);
            }
        }
        Value::Object(_) => {}
    }
}

fn display_name_for_blocker(rec: &Value) -> &str {
    if let Some(s) = rec.get("display_name").and_then(|v| v.as_str()) {
        return s;
    }
    if let Some(s) = rec.get("vendor_name").and_then(|v| v.as_str()) {
        return s;
    }
    ""
}

fn block_keys_for_side(rec: &Value, default_entity_type: &str) -> Vec<String> {
    if !rec.is_object() {
        return Vec::new();
    }
    let entity_type = rec
        .get("entity_type")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(default_entity_type);
    let name = display_name_for_blocker(rec);

    let (stem_key, token_surface) = match entity_type {
        "agency" => {
            let cid = rec
                .get("_canonical_agency_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            (cid, clean_surface(name))
        }
        "procurement" => (String::new(), clean_surface(name)),
        _ => {
            let stem = vendor_stem(name);
            let ts = if !stem.is_empty() {
                stem.clone()
            } else {
                clean_surface(name)
            };
            (stem, ts)
        }
    };

    let mut keys: BTreeSet<String> = BTreeSet::new();
    if !stem_key.is_empty() {
        keys.insert(format!("stem:{stem_key}"));
    }
    for tok in token_surface.split_whitespace() {
        if tok.encode_utf16().count() < 2 || is_blocker_stopword(tok) {
            continue;
        }
        keys.insert(format!("tok:{tok}"));
    }
    let attrs = rec.get("attrs");
    for pin_val in [
        rec.get("pin"),
        rec.get("epin"),
        attrs.and_then(|a| a.get("pin")),
        attrs.and_then(|a| a.get("epin")),
    ] {
        if let Some(v) = pin_val {
            let s = match v {
                Value::String(s) => s.as_str(),
                _ => continue,
            };
            if s.is_empty() {
                continue;
            }
            let np = normalize_pin(s);
            if !np.is_empty() {
                keys.insert(format!("pin:{np}"));
            }
        }
    }
    keys.into_iter().collect()
}

#[derive(Deserialize)]
struct GenerateCandidatesInput {
    records: Vec<Value>,
    #[serde(default)]
    entity_type: Option<String>,
}

#[derive(Serialize)]
struct CandidateIndexRow {
    left_index: u32,
    right_index: u32,
    shared_keys: Vec<String>,
}

#[no_mangle]
pub extern "C" fn generate_candidates_indices(ptr: *const u8, len: usize) -> u64 {
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    let Ok(input) = serde_json::from_slice::<GenerateCandidatesInput>(bytes) else {
        return pack_string("{\"error\":\"invalid_json\"}".to_string());
    };
    let default_et = input.entity_type.as_deref().unwrap_or("vendor");
    let rows = generate_candidate_rows(&input.records, default_et);
    match serde_json::to_string(&rows) {
        Ok(s) => pack_string(s),
        Err(_) => pack_string("{\"error\":\"serialize_failed\"}".to_string()),
    }
}

fn generate_candidate_rows(records: &[Value], default_et: &str) -> Vec<CandidateIndexRow> {
    let mut buckets: HashMap<String, Vec<u32>> = HashMap::new();
    let mut pairs: HashMap<u64, Vec<u32>> = HashMap::new();
    let mut key_intern: HashMap<String, u32> = HashMap::new();
    let mut key_table: Vec<String> = Vec::new();

    for (idx_usize, rec) in records.iter().enumerate() {
        if !rec.is_object() {
            continue;
        }
        let idx = idx_usize as u32;
        let keys = block_keys_for_side(rec, default_et);
        for key in keys {
            let key_id = if let Some(&kid) = key_intern.get(&key) {
                kid
            } else {
                let kid = key_table.len() as u32;
                key_table.push(key.clone());
                key_intern.insert(key.clone(), kid);
                kid
            };
            let bucket = buckets.entry(key).or_default();
            for &prior in bucket.iter() {
                let (lo, hi) = if prior < idx {
                    (prior, idx)
                } else {
                    (idx, prior)
                };
                let pair_key = ((lo as u64) << 32) | (hi as u64);
                pairs.entry(pair_key).or_default().push(key_id);
            }
            bucket.push(idx);
        }
    }

    let mut ordered: Vec<(u64, Vec<u32>)> = pairs.into_iter().collect();
    ordered.sort_unstable_by_key(|(pk, _)| *pk);

    ordered
        .into_iter()
        .map(|(pk, mut kids)| {
            kids.sort_unstable();
            kids.dedup();
            let mut sk: Vec<String> = kids.into_iter().map(|k| key_table[k as usize].clone()).collect();
            sk.sort_unstable();
            CandidateIndexRow {
                left_index: (pk >> 32) as u32,
                right_index: (pk & 0xffff_ffff) as u32,
                shared_keys: sk,
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Authority Keys (`authority_key_pin_epin_v1`)
// ---------------------------------------------------------------------------

fn is_nullish_id(s: &str) -> bool {
    matches!(
        s,
        "0" | "NA"
            | "NONE"
            | "NULL"
            | "TBD"
            | "UNKNOWN"
            | "UNAVAILABLE"
            | "NOTAPPLICABLE"
            | "NOTPROVIDED"
    )
}

fn normalize_hard_identifier(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        for uc in ch.to_uppercase() {
            if uc.is_ascii_alphanumeric() {
                out.push(uc);
            }
        }
    }
    if is_nullish_id(&out) {
        String::new()
    } else {
        out
    }
}

fn clean_scheme(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_us = true;
    for ch in raw.trim().chars() {
        for lc in ch.to_lowercase() {
            if lc.is_ascii_alphanumeric() {
                out.push(lc);
                prev_us = false;
            } else if !prev_us {
                out.push('_');
                prev_us = true;
            }
        }
    }
    while out.ends_with('_') {
        out.pop();
    }
    out
}

fn clean_scope(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        for lc in ch.to_lowercase() {
            if lc.is_ascii_alphanumeric() || lc == ':' || lc == '_' {
                out.push(lc);
            } else if lc == '-' {
                out.push('_');
            }
        }
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct AuthorityKey {
    scheme: String,
    issuing_authority: String,
    value: String,
    scope: String,
}

impl AuthorityKey {
    fn id(&self) -> String {
        format!(
            "{}:{}:{}:{}",
            self.scheme, self.issuing_authority, self.value, self.scope
        )
    }
}

fn normalized_explicit_key(val: &Value) -> Option<AuthorityKey> {
    let obj = val.as_object()?;
    let scheme = clean_scheme(obj.get("scheme").and_then(|v| v.as_str()).unwrap_or(""));
    let issuing_authority = normalize_hard_identifier(
        obj.get("issuing_authority")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
    );
    let value = normalize_hard_identifier(obj.get("value").and_then(|v| v.as_str()).unwrap_or(""));
    let scope = clean_scope(obj.get("scope").and_then(|v| v.as_str()).unwrap_or(""));
    if scheme.is_empty() || issuing_authority.is_empty() || value.is_empty() || scope.is_empty() {
        return None;
    }
    Some(AuthorityKey {
        scheme,
        issuing_authority,
        value,
        scope,
    })
}

fn is_valid_pin_epin_value(value: &str) -> bool {
    let b = value.as_bytes();
    b.len() >= 7
        && b[0].is_ascii_digit()
        && b[1].is_ascii_digit()
        && b[2].is_ascii_digit()
        && b[3..].iter().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
}

fn first_non_null_str<'a>(vals: &[Option<&'a Value>]) -> Option<&'a str> {
    for opt in vals {
        if let Some(v) = opt {
            if !v.is_null() {
                if let Some(s) = v.as_str() {
                    return Some(s);
                }
            }
        }
    }
    None
}

fn authority_keys_for_side(side: &Value) -> Vec<AuthorityKey> {
    let attrs = side.get("attrs").filter(|v| v.is_object());
    let mut keys: BTreeMap<String, AuthorityKey> = BTreeMap::new();

    for container in [Some(side), attrs].into_iter().flatten() {
        if let Some(ak) = container.get("authority_keys") {
            match ak {
                Value::Array(arr) => {
                    for raw in arr {
                        if let Some(k) = normalized_explicit_key(raw) {
                            keys.insert(k.id(), k);
                        }
                    }
                }
                _ => {
                    if let Some(k) = normalized_explicit_key(ak) {
                        keys.insert(k.id(), k);
                    }
                }
            }
        }
    }

    for field in ["pin", "epin"] {
        let ia_field = format!("{field}_issuing_authority");
        let sc_field = format!("{field}_scope");
        for container in [Some(side), attrs].into_iter().flatten() {
            let Some(raw_field) = container.get(field) else {
                continue;
            };
            let ctx_ia = first_non_null_str(&[
                container.get(&ia_field),
                attrs.and_then(|a| a.get(&ia_field)),
                side.get(&ia_field),
                container.get("issuing_authority"),
                attrs.and_then(|a| a.get("issuing_authority")),
                side.get("issuing_authority"),
            ]);
            let ctx_scope = first_non_null_str(&[
                container.get(&sc_field),
                attrs.and_then(|a| a.get(&sc_field)),
                side.get(&sc_field),
                container.get("authority_scope"),
                attrs.and_then(|a| a.get("authority_scope")),
                side.get("authority_scope"),
            ]);
            let mut raw_vals = Vec::new();
            collect_str_values(Some(raw_field), &mut raw_vals);
            for raw in raw_vals {
                let value = normalize_hard_identifier(&raw);
                if !is_valid_pin_epin_value(&value) {
                    continue;
                }
                let ia_raw = ctx_ia.unwrap_or(&value[0..3]);
                let issuing_authority = normalize_hard_identifier(ia_raw);
                let scope = clean_scope(ctx_scope.unwrap_or("nyc_procurement"));
                if issuing_authority.is_empty() || scope.is_empty() {
                    continue;
                }
                let k = AuthorityKey {
                    scheme: "nyc_procurement_pin".to_string(),
                    issuing_authority,
                    value,
                    scope,
                };
                keys.insert(k.id(), k);
            }
        }
    }

    keys.into_values().collect()
}

// ---------------------------------------------------------------------------
// Pair Features (`pair_features_v2`) & Conventional v2 Scorer
// ---------------------------------------------------------------------------

const LEGAL_FORMS_DESC: [(&str, &str); 18] = [
    ("INCORPORATED", "INC"),
    ("CORPORATION", "CORP"),
    ("COMPANY", "COMPANY"),
    ("LIMITED", "LTD"),
    ("P L L C", "PLLC"),
    ("L L C", "LLC"),
    ("L L P", "LLP"),
    ("CORP", "CORP"),
    ("PLLC", "PLLC"),
    ("INC", "INC"),
    ("LLC", "LLC"),
    ("LLP", "LLP"),
    ("LTD", "LTD"),
    ("L P", "LP"),
    ("P C", "PC"),
    ("CO", "COMPANY"),
    ("LP", "LP"),
    ("PC", "PC"),
];

fn legal_form(surface: &str) -> Option<&'static str> {
    for (suffix, form) in LEGAL_FORMS_DESC {
        if surface == suffix
            || (surface.ends_with(suffix)
                && surface.len() > suffix.len()
                && surface.as_bytes()[surface.len() - suffix.len() - 1] == b' ')
        {
            return Some(form);
        }
    }
    None
}

fn strip_legal_form_tokens(pieces: Vec<String>) -> Vec<String> {
    let joined = pieces.join(" ");
    for (suffix, _) in LEGAL_FORMS_DESC {
        if joined == suffix {
            return Vec::new();
        }
        if joined.ends_with(suffix)
            && joined.len() > suffix.len()
            && joined.as_bytes()[joined.len() - suffix.len() - 1] == b' '
        {
            let head = &joined[..joined.len() - suffix.len() - 1];
            return head.split(' ').filter(|s| !s.is_empty()).map(str::to_string).collect();
        }
    }
    pieces
}

fn expand_agency_token(tok: &str) -> &str {
    match tok {
        "COMM" => "COMMUNITY",
        "DEV" => "DEVELOPMENT",
        "DEPT" => "DEPARTMENT",
        "INFO" => "INFORMATION",
        "SRVS" | "SVCS" => "SERVICES",
        "TECH" => "TECHNOLOGY",
        "TELECOMM" => "TELECOMMUNICATIONS",
        _ => tok,
    }
}

fn agency_place(tok: &str) -> Option<&'static str> {
    match tok {
        "BRONX" => Some("bronx"),
        "BROOKLYN" | "KINGS" => Some("brooklyn"),
        "MANHATTAN" => Some("manhattan"),
        "QUEENS" => Some("queens"),
        "RICHMOND" | "STATEN" => Some("staten_island"),
        _ => None,
    }
}

fn vendor_abbreviation(tok: &str) -> Option<&'static str> {
    match tok {
        "CNTR" | "CTR" => Some("CENTER"),
        "ASSOC" => Some("ASSOCIATES"),
        "ASSN" => Some("ASSOCIATION"),
        "BROS" => Some("BROTHERS"),
        "CO" => Some("COMPANY"),
        "CORP" => Some("CORPORATION"),
        "DEPT" => Some("DEPARTMENT"),
        "DIV" => Some("DIVISION"),
        "ENG" => Some("ENGINEERING"),
        "ENT" => Some("ENTERPRISES"),
        "GOVT" => Some("GOVERNMENT"),
        "INTL" => Some("INTERNATIONAL"),
        "MGMT" => Some("MANAGEMENT"),
        "MFG" => Some("MANUFACTURING"),
        "SYS" => Some("SYSTEMS"),
        "TECH" => Some("TECHNOLOGY"),
        "SVCS" => Some("SERVICES"),
        "SRVC" => Some("SERVICE"),
        "TRANS" => Some("TRANSPORTATION"),
        _ => None,
    }
}

fn identity_tokens_from_surface(surface: &str, entity_type: &str) -> Vec<String> {
    let mut pieces: Vec<String> = surface
        .split(' ')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if entity_type == "vendor" {
        pieces = strip_legal_form_tokens(pieces);
    }
    if entity_type == "agency" {
        pieces = pieces
            .into_iter()
            .map(|p| expand_agency_token(&p).to_string())
            .collect();
    }
    let mut seen = HashSet::with_capacity(pieces.len());
    let mut out = Vec::with_capacity(pieces.len());
    for p in pieces {
        if matches!(p.as_str(), "AND" | "OF" | "THE") {
            continue;
        }
        if entity_type == "agency" && matches!(p.as_str(), "DEPARTMENT" | "OFFICE" | "SERVICES") {
            continue;
        }
        if seen.insert(p.clone()) {
            out.push(p);
        }
    }
    out
}

fn display_name_for_features(side: &Value) -> &str {
    for key in ["display_name", "vendor_name", "name", "title"] {
        if let Some(s) = side.get(key).and_then(|v| v.as_str()) {
            return s;
        }
    }
    ""
}

fn contract_id_values(side: &Value) -> Vec<String> {
    let attrs = side.get("attrs");
    let mut set = BTreeSet::new();
    for key in [
        "contract_id",
        "contract_ids",
        "contractId",
        "ctr_id",
        "prime_contract_id",
        "contract_number",
    ] {
        for container in [Some(side), attrs].into_iter().flatten() {
            let mut vals = Vec::new();
            collect_str_values(container.get(key), &mut vals);
            for v in vals {
                let norm = normalize_hard_identifier(&v);
                if !norm.is_empty() {
                    set.insert(norm);
                }
            }
        }
    }
    set.into_iter().collect()
}

fn bounded_levenshtein(a: &str, b: &str, max_dist: usize) -> usize {
    if a == b {
        return 0;
    }
    let ac: Vec<u16> = a.encode_utf16().collect();
    let bc: Vec<u16> = b.encode_utf16().collect();
    if ac.len().abs_diff(bc.len()) > max_dist {
        return max_dist + 1;
    }
    let mut prev: Vec<usize> = (0..=bc.len()).collect();
    let mut curr = vec![0usize; bc.len() + 1];
    for i in 1..=ac.len() {
        curr[0] = i;
        let mut row_min = curr[0];
        for j in 1..=bc.len() {
            let cost = if ac[i - 1] == bc[j - 1] { 0 } else { 1 };
            curr[j] = (curr[j - 1] + 1)
                .min(prev[j] + 1)
                .min(prev[j - 1] + cost);
            if curr[j] < row_min {
                row_min = curr[j];
            }
        }
        if row_min > max_dist {
            return max_dist + 1;
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[bc.len()]
}

fn abbreviation_matches(left: &[String], right: &[String]) -> usize {
    let left_set: HashSet<&str> = left.iter().map(String::as_str).collect();
    let right_set: HashSet<&str> = right.iter().map(String::as_str).collect();
    let mut count = 0;
    for lt in left {
        if right_set.contains(lt.as_str()) {
            continue;
        }
        for rt in right {
            if left_set.contains(rt.as_str()) {
                continue;
            }
            if lt != rt
                && (vendor_abbreviation(lt) == Some(rt.as_str())
                    || vendor_abbreviation(rt) == Some(lt.as_str()))
            {
                count += 1;
                break;
            }
        }
    }
    count
}

#[derive(Serialize)]
struct DbaInfo {
    primary: String,
    alias: String,
    separator: String,
}

fn is_word_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn extract_dba(name: &str) -> Option<DbaInfo> {
    let raw = name.trim();
    let upper = raw.to_uppercase();
    let bytes = upper.as_bytes();
    // Patterns matching `/\b(DBA|D\/B\/A|D\.B\.A\.|AKA|A\/K\/A|A\.K\.A\.|FKA|F\/K\/A|F\.K\.A\.|T\/A)\b/i`
    // Note: in JS `\b` after `.` requires next char to be a word char, while `\b` after letter requires non-word/end.
    const SEPS: [&str; 10] = [
        "DBA", "D/B/A", "D.B.A.", "AKA", "A/K/A", "A.K.A.", "FKA", "F/K/A", "F.K.A.", "T/A",
    ];
    let mut best: Option<(usize, usize, &str)> = None;
    for sep in SEPS {
        let sb = sep.as_bytes();
        let mut pos = 0;
        while pos + sb.len() <= bytes.len() {
            if &bytes[pos..pos + sb.len()] == sb {
                let left_ok = pos == 0 || !is_word_char(bytes[pos - 1]);
                let end = pos + sb.len();
                let last_is_word = is_word_char(sb[sb.len() - 1]);
                let right_ok = if last_is_word {
                    end == bytes.len() || !is_word_char(bytes[end])
                } else {
                    end < bytes.len() && is_word_char(bytes[end])
                };
                if left_ok && right_ok {
                    match best {
                        Some((bpos, _, _)) if pos >= bpos => {}
                        _ => best = Some((pos, end, sep)),
                    }
                    break;
                }
            }
            pos += 1;
        }
    }
    let (idx, end, sep) = best?;
    let primary = raw[..idx].trim();
    let alias = raw[end..].trim();
    if primary.is_empty() || alias.is_empty() {
        return None;
    }
    Some(DbaInfo {
        primary: primary.to_string(),
        alias: alias.to_string(),
        separator: sep.to_string(),
    })
}

#[derive(Serialize)]
struct TypoProximity {
    close: bool,
    distance: i32,
}

#[derive(Serialize)]
struct PairFeatures {
    features_version: &'static str,
    family: String,
    left_stem: String,
    right_stem: String,
    stem_equal: bool,
    token_jaccard: f64,
    shared_tokens: Vec<String>,
    left_token_count: usize,
    right_token_count: usize,
    length_ratio: f64,
    name_containment: bool,
    pin_epin_equal: bool,
    pin_epin_conflict: bool,
    shared_pin_epin: Vec<String>,
    authority_key_equal: bool,
    authority_key_conflict: bool,
    shared_authority_keys: Vec<AuthorityKey>,
    left_authority_keys: Vec<AuthorityKey>,
    right_authority_keys: Vec<AuthorityKey>,
    contract_id_equal: bool,
    contract_id_conflict: bool,
    shared_contract_ids: Vec<String>,
    hard_id_equal: bool,
    hard_id_conflict: bool,
    left_legal_form: Option<&'static str>,
    right_legal_form: Option<&'static str>,
    legal_form_conflict: bool,
    agency_place_conflict: bool,
    typo_proximity: TypoProximity,
    stem_truncation: bool,
    abbreviation_matches: usize,
    left_dba: Option<DbaInfo>,
    right_dba: Option<DbaInfo>,
}

#[derive(Serialize)]
struct PairScore {
    decision: &'static str,
    confidence: f64,
    method: String,
    matcher_version: &'static str,
}

fn extract_features_pair(left: &Value, right: &Value, opt_entity_type: Option<&str>) -> PairFeatures {
    let family = opt_entity_type
        .or_else(|| left.get("entity_type").and_then(|v| v.as_str()))
        .or_else(|| right.get("entity_type").and_then(|v| v.as_str()))
        .unwrap_or("vendor");
    let left_name = display_name_for_features(left);
    let right_name = display_name_for_features(right);
    let left_surface = comparison_surface(left_name);
    let right_surface = comparison_surface(right_name);

    let left_stem = match family {
        "agency" => left
            .get("_canonical_agency_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        "vendor" => vendor_stem(left_name),
        _ => left_surface.clone(),
    };
    let right_stem = match family {
        "agency" => right
            .get("_canonical_agency_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        "vendor" => vendor_stem(right_name),
        _ => right_surface.clone(),
    };

    let left_pieces = identity_tokens_from_surface(&left_surface, family);
    let right_pieces = identity_tokens_from_surface(&right_surface, family);
    let right_piece_set: HashSet<&str> = right_pieces.iter().map(String::as_str).collect();
    let mut shared_pieces: Vec<String> = left_pieces
        .iter()
        .filter(|p| right_piece_set.contains(p.as_str()))
        .cloned()
        .collect();
    shared_pieces.sort_unstable();

    let union_size = left_pieces.len() + right_pieces.len() - shared_pieces.len();
    let token_jaccard = if union_size == 0 {
        0.0
    } else {
        shared_pieces.len() as f64 / union_size as f64
    };

    let longer_surface = left_surface.len().max(right_surface.len());
    let length_ratio = if longer_surface == 0 {
        0.0
    } else {
        left_surface.len().min(right_surface.len()) as f64 / longer_surface as f64
    };

    let name_containment = !left_surface.is_empty()
        && !right_surface.is_empty()
        && (left_surface.contains(&right_surface) || right_surface.contains(&left_surface));

    let left_ak = authority_keys_for_side(left);
    let right_ak = authority_keys_for_side(right);
    let right_ak_ids: HashSet<String> = right_ak.iter().map(|k| k.id()).collect();
    let shared_ak: Vec<AuthorityKey> = left_ak
        .iter()
        .filter(|k| right_ak_ids.contains(&k.id()))
        .cloned()
        .collect();
    let shared_ids: Vec<String> = shared_ak
        .iter()
        .map(|k| k.value.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    let left_cids = contract_id_values(left);
    let right_cids = contract_id_values(right);
    let right_cid_set: HashSet<&str> = right_cids.iter().map(String::as_str).collect();
    let shared_cids: Vec<String> = left_cids
        .iter()
        .filter(|id| right_cid_set.contains(id.as_str()))
        .cloned()
        .collect();

    let pin_epin_conflict = shared_ak.is_empty()
        && left_ak
            .iter()
            .any(|lk| right_ak.iter().any(|rk| lk.scheme == rk.scheme && lk.scope == rk.scope));
    let contract_id_conflict =
        !left_cids.is_empty() && !right_cids.is_empty() && shared_cids.is_empty();
    let hard_id_equal = !shared_ids.is_empty() || !shared_cids.is_empty();

    let left_form = if family == "vendor" {
        legal_form(&left_surface)
    } else {
        None
    };
    let right_form = if family == "vendor" {
        legal_form(&right_surface)
    } else {
        None
    };
    let legal_form_conflict = match (left_form, right_form) {
        (Some(a), Some(b)) => a != b,
        _ => false,
    };

    let agency_place_conflict = if family == "agency" {
        let lp: HashSet<&str> = left_pieces.iter().filter_map(|p| agency_place(p)).collect();
        let rp: HashSet<&str> = right_pieces.iter().filter_map(|p| agency_place(p)).collect();
        !lp.is_empty() && !rp.is_empty() && lp.is_disjoint(&rp)
    } else {
        false
    };

    let typo_proximity = if family == "vendor"
        && !left_stem.is_empty()
        && !right_stem.is_empty()
        && left_stem != right_stem
        && left_stem.encode_utf16().count() >= 4
        && right_stem.encode_utf16().count() >= 4
    {
        let d = bounded_levenshtein(&left_stem, &right_stem, 2);
        TypoProximity {
            close: d <= 2,
            distance: d as i32,
        }
    } else {
        TypoProximity {
            close: false,
            distance: -1,
        }
    };

    let stem_truncation = if family == "vendor"
        && !left_stem.is_empty()
        && !right_stem.is_empty()
        && left_stem != right_stem
    {
        let (shorter, longer) = if left_stem.len() < right_stem.len() {
            (&left_stem, &right_stem)
        } else {
            (&right_stem, &left_stem)
        };
        let slen = shorter.encode_utf16().count();
        let llen = longer.encode_utf16().count();
        slen >= 5 && longer.starts_with(shorter.as_str()) && (llen - slen) <= 4
    } else {
        false
    };

    let abbr_matches = if family == "vendor" {
        abbreviation_matches(&left_pieces, &right_pieces)
    } else {
        0
    };

    PairFeatures {
        features_version: FEATURES_VERSION,
        family: family.to_string(),
        stem_equal: !left_stem.is_empty() && left_stem == right_stem,
        left_stem,
        right_stem,
        token_jaccard,
        left_token_count: left_pieces.len(),
        right_token_count: right_pieces.len(),
        shared_tokens: shared_pieces,
        length_ratio,
        name_containment,
        pin_epin_equal: !shared_ids.is_empty(),
        pin_epin_conflict,
        shared_pin_epin: shared_ids,
        authority_key_equal: !shared_ak.is_empty(),
        authority_key_conflict: pin_epin_conflict,
        shared_authority_keys: shared_ak,
        left_authority_keys: left_ak,
        right_authority_keys: right_ak,
        contract_id_equal: !shared_cids.is_empty(),
        contract_id_conflict,
        shared_contract_ids: shared_cids,
        hard_id_equal,
        hard_id_conflict: !hard_id_equal && (pin_epin_conflict || contract_id_conflict),
        left_legal_form: left_form,
        right_legal_form: right_form,
        legal_form_conflict,
        agency_place_conflict,
        typo_proximity,
        stem_truncation,
        abbreviation_matches: abbr_matches,
        left_dba: if family == "vendor" {
            extract_dba(left_name)
        } else {
            None
        },
        right_dba: if family == "vendor" {
            extract_dba(right_name)
        } else {
            None
        },
    }
}

fn score_features(f: &PairFeatures) -> PairScore {
    let mk = |decision: &'static str, confidence: f64, method: String| PairScore {
        decision,
        confidence,
        method,
        matcher_version: MATCHERS_VERSION,
    };
    if f.authority_key_equal {
        return mk("same", 0.995, "scoped_authority_key_equal_v1".to_string());
    }
    if f.contract_id_equal {
        return mk("same", 0.995, "contract_id_equal_v0".to_string());
    }
    if f.family == "procurement" && f.hard_id_conflict {
        return mk("different", 0.995, "hard_id_conflict_v0".to_string());
    }
    if f.family == "agency" && f.agency_place_conflict {
        return mk("different", 0.98, "agency_place_conflict_v0".to_string());
    }
    if f.family == "vendor" && f.legal_form_conflict && f.token_jaccard == 1.0 {
        return mk("different", 0.97, "vendor_legal_form_conflict_v0".to_string());
    }
    if f.stem_equal && f.family != "procurement" {
        return mk("same", 0.985, format!("{}_stem_equal_v0", f.family));
    }
    if f.family != "procurement" && !f.legal_form_conflict && f.token_jaccard >= 0.9 {
        return mk("same", 0.95, format!("{}_token_similarity_v0", f.family));
    }
    if f.family == "vendor"
        && !f.legal_form_conflict
        && f.typo_proximity.close
        && f.token_jaccard >= 0.5
        && !f.shared_tokens.is_empty()
    {
        return mk("same", 0.93, "vendor_typo_proximity_v1".to_string());
    }
    if f.family == "vendor"
        && !f.legal_form_conflict
        && f.stem_truncation
        && (!f.shared_tokens.is_empty() || f.hard_id_equal)
    {
        return mk("same", 0.92, "vendor_truncation_v1".to_string());
    }
    if f.family == "vendor" && !f.legal_form_conflict && f.abbreviation_matches > 0 {
        let unmatched_left = f.left_token_count.saturating_sub(f.shared_tokens.len());
        let unmatched_right = f.right_token_count.saturating_sub(f.shared_tokens.len());
        if f.abbreviation_matches >= unmatched_left && f.abbreviation_matches >= unmatched_right {
            return mk("same", 0.91, "vendor_abbreviation_v1".to_string());
        }
    }
    let raw = (0.45 + (f.token_jaccard * 0.35) + (f.length_ratio * 0.04)).min(0.84);
    // Exact JS `Number(confidence.toFixed(3))`
    let rounded: f64 = format!("{raw:.3}").parse().unwrap_or(raw);
    mk("unresolved", rounded, format!("{}_similarity_v0", f.family))
}

#[derive(Deserialize)]
struct PairInput {
    left: Value,
    right: Value,
    #[serde(default)]
    entity_type: Option<String>,
}

#[derive(Deserialize)]
struct ScorePairsBatchInput {
    pairs: Vec<PairInput>,
    #[serde(default)]
    include_features: bool,
}

#[derive(Serialize)]
struct ScoredPairOut {
    score: PairScore,
    #[serde(skip_serializing_if = "Option::is_none")]
    features: Option<PairFeatures>,
}

#[no_mangle]
pub extern "C" fn score_pairs_batch(ptr: *const u8, len: usize) -> u64 {
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    let Ok(input) = serde_json::from_slice::<ScorePairsBatchInput>(bytes) else {
        return pack_string("{\"error\":\"invalid_json\"}".to_string());
    };
    let out: Vec<ScoredPairOut> = input
        .pairs
        .iter()
        .map(|p| {
            let f = extract_features_pair(&p.left, &p.right, p.entity_type.as_deref());
            let s = score_features(&f);
            ScoredPairOut {
                score: s,
                features: if input.include_features { Some(f) } else { None },
            }
        })
        .collect();
    match serde_json::to_string(&out) {
        Ok(s) => pack_string(s),
        Err(_) => pack_string("{\"error\":\"serialize_failed\"}".to_string()),
    }
}

#[derive(Deserialize)]
struct BlockAndScoreInput {
    records: Vec<Value>,
    #[serde(default)]
    entity_type: Option<String>,
    #[serde(default)]
    include_features: bool,
}

#[derive(Serialize)]
struct BlockedScoredRow {
    left_index: u32,
    right_index: u32,
    shared_keys: Vec<String>,
    score: PairScore,
    #[serde(skip_serializing_if = "Option::is_none")]
    features: Option<PairFeatures>,
}

#[no_mangle]
pub extern "C" fn block_and_score_records(ptr: *const u8, len: usize) -> u64 {
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    let Ok(input) = serde_json::from_slice::<BlockAndScoreInput>(bytes) else {
        return pack_string("{\"error\":\"invalid_json\"}".to_string());
    };
    let default_et = input.entity_type.as_deref().unwrap_or("vendor");
    let cands = generate_candidate_rows(&input.records, default_et);
    let out: Vec<BlockedScoredRow> = cands
        .into_iter()
        .map(|c| {
            let left = &input.records[c.left_index as usize];
            let right = &input.records[c.right_index as usize];
            let f = extract_features_pair(left, right, Some(default_et));
            let s = score_features(&f);
            BlockedScoredRow {
                left_index: c.left_index,
                right_index: c.right_index,
                shared_keys: c.shared_keys,
                score: s,
                features: if input.include_features { Some(f) } else { None },
            }
        })
        .collect();
    match serde_json::to_string(&out) {
        Ok(s) => pack_string(s),
        Err(_) => pack_string("{\"error\":\"serialize_failed\"}".to_string()),
    }
}

#[no_mangle]
pub extern "C" fn vendor_stem_batch(ptr: *const u8, len: usize) -> u64 {
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    let Ok(names) = serde_json::from_slice::<Vec<String>>(bytes) else {
        return pack_string("{\"error\":\"invalid_json\"}".to_string());
    };
    let out: Vec<String> = names.iter().map(|n| vendor_stem(n)).collect();
    match serde_json::to_string(&out) {
        Ok(s) => pack_string(s),
        Err(_) => pack_string("{\"error\":\"serialize_failed\"}".to_string()),
    }
}
