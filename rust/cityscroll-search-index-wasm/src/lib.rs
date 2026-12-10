//! Compact delta-varint binary inverted index in Rust/WASM (`cityscroll.search_index.v1`, Pilot D).
//!
//! Binary layout (`CSIX` v1):
//!   Header (16 bytes): [magic "CSIX" u32 LE, version u32 LE = 1, doc_count u32 LE, term_count u32 LE]
//!   Family table (`doc_count` bytes): u8 family_id per doc_id
//!   Term directory (`term_count` entries, sorted lexicographically by UTF-8 term):
//!     [term_len u16 LE, term_bytes, postings_offset u32 LE, postings_len u32 LE]
//!   Postings blob: delta-varint encoded sorted doc_id lists

use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashSet};
use std::slice;

const MAGIC: u32 = 0x58495343; // "CSIX"
const VERSION: u32 = 1;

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

fn pack_bytes(mut bytes: Vec<u8>) -> u64 {
    bytes.shrink_to_fit();
    let ptr = bytes.as_mut_ptr() as u64;
    let len = bytes.len() as u64;
    std::mem::forget(bytes);
    (ptr << 32) | len
}

fn tokenize(text: &str) -> Vec<String> {
    let mut toks = Vec::new();
    let mut cur = String::new();
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                cur.push(lc);
            }
        } else if !cur.is_empty() {
            if cur.len() >= 2 {
                toks.push(std::mem::take(&mut cur));
            } else {
                cur.clear();
            }
        }
    }
    if cur.len() >= 2 {
        toks.push(cur);
    }
    toks
}

fn encode_varint(mut v: u32, out: &mut Vec<u8>) {
    while v >= 0x80 {
        out.push(((v as u8) & 0x7f) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

fn decode_postings(bytes: &[u8]) -> Vec<u32> {
    let mut out = Vec::new();
    let mut prev = 0u32;
    let mut i = 0;
    while i < bytes.len() {
        let mut shift = 0u32;
        let mut delta = 0u32;
        loop {
            if i >= bytes.len() {
                return out;
            }
            let b = bytes[i];
            i += 1;
            delta |= ((b & 0x7f) as u32) << shift;
            if (b & 0x80) == 0 {
                break;
            }
            shift += 7;
        }
        prev = prev.saturating_add(delta);
        out.push(prev);
    }
    out
}

struct LoadedIndex {
    doc_count: u32,
    families: Vec<u8>,
    terms: Vec<(String, u32, u32)>, // sorted by term
    postings: Vec<u8>,
}

thread_local! {
    static LOADED_INDEX: RefCell<Option<LoadedIndex>> = const { RefCell::new(None) };
}

#[derive(Deserialize)]
struct BuildDoc {
    family: u8,
    text: String,
}

#[no_mangle]
pub extern "C" fn build_index_bin(ptr: *const u8, len: usize) -> u64 {
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    let Ok(docs) = serde_json::from_slice::<Vec<BuildDoc>>(bytes) else {
        return pack_bytes(Vec::new());
    };
    let doc_count = docs.len() as u32;
    let mut families: Vec<u8> = Vec::with_capacity(docs.len());
    let mut postings_map: BTreeMap<String, Vec<u32>> = BTreeMap::new();

    for (doc_id, d) in docs.iter().enumerate() {
        families.push(d.family);
        let mut seen: HashSet<String> = HashSet::new();
        for tok in tokenize(&d.text) {
            if seen.insert(tok.clone()) {
                postings_map.entry(tok).or_default().push(doc_id as u32);
            }
        }
    }

    let mut postings_blob: Vec<u8> = Vec::new();
    let mut dir_bytes: Vec<u8> = Vec::new();
    let term_count = postings_map.len() as u32;

    for (term, list) in &postings_map {
        let start = postings_blob.len() as u32;
        let mut prev = 0u32;
        for &id in list {
            encode_varint(id - prev, &mut postings_blob);
            prev = id;
        }
        let plen = (postings_blob.len() as u32) - start;
        let tb = term.as_bytes();
        let tlen = tb.len().min(u16::MAX as usize) as u16;
        dir_bytes.extend_from_slice(&tlen.to_le_bytes());
        dir_bytes.extend_from_slice(&tb[..tlen as usize]);
        dir_bytes.extend_from_slice(&start.to_le_bytes());
        dir_bytes.extend_from_slice(&plen.to_le_bytes());
    }

    let mut out = Vec::with_capacity(16 + families.len() + dir_bytes.len() + postings_blob.len());
    out.extend_from_slice(&MAGIC.to_le_bytes());
    out.extend_from_slice(&VERSION.to_le_bytes());
    out.extend_from_slice(&doc_count.to_le_bytes());
    out.extend_from_slice(&term_count.to_le_bytes());
    out.extend_from_slice(&families);
    out.extend_from_slice(&dir_bytes);
    out.extend_from_slice(&postings_blob);
    pack_bytes(out)
}

#[no_mangle]
pub extern "C" fn load_index_bin(ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() || len < 16 {
        return 1;
    }
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    let magic = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let doc_count = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let term_count = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    if magic != MAGIC || version != VERSION {
        return 2;
    }
    let mut pos = 16usize;
    let fam_end = pos + doc_count as usize;
    if fam_end > bytes.len() {
        return 3;
    }
    let families = bytes[pos..fam_end].to_vec();
    pos = fam_end;

    let mut terms = Vec::with_capacity(term_count as usize);
    for _ in 0..term_count {
        if pos + 2 > bytes.len() {
            return 4;
        }
        let tlen = u16::from_le_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        pos += 2;
        if pos + tlen + 8 > bytes.len() {
            return 4;
        }
        let Ok(term) = std::str::from_utf8(&bytes[pos..pos + tlen]) else {
            return 5;
        };
        pos += tlen;
        let p_off = u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]);
        let p_len = u32::from_le_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]]);
        pos += 8;
        terms.push((term.to_string(), p_off, p_len));
    }
    let postings = bytes[pos..].to_vec();

    LOADED_INDEX.with(|cell| {
        *cell.borrow_mut() = Some(LoadedIndex {
            doc_count,
            families,
            terms,
            postings,
        });
    });
    0
}

#[derive(Deserialize)]
struct QueryReq {
    /// CNF retrieval groups: AND across outer Vec, OR across inner Vec (e.g. plural variants)
    groups: Vec<Vec<String>>,
    #[serde(default)]
    family: Option<u8>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Serialize)]
struct QueryResp {
    doc_ids: Vec<u32>,
    total_hits: usize,
    doc_count: u32,
}

fn lookup_term_postings(idx: &LoadedIndex, term: &str) -> Vec<u32> {
    let lc = term.to_lowercase();
    if let Ok(pos) = idx.terms.binary_search_by(|(t, _, _)| t.as_str().cmp(lc.as_str())) {
        let (_, off, len) = &idx.terms[pos];
        let s = *off as usize;
        let e = s + *len as usize;
        if e <= idx.postings.len() {
            return decode_postings(&idx.postings[s..e]);
        }
    }
    Vec::new()
}

fn union_sorted(lists: Vec<Vec<u32>>) -> Vec<u32> {
    if lists.is_empty() {
        return Vec::new();
    }
    if lists.len() == 1 {
        return lists.into_iter().next().unwrap();
    }
    let mut merged: Vec<u32> = lists.into_iter().flatten().collect();
    merged.sort_unstable();
    merged.dedup();
    merged
}

fn intersect_sorted(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if a[i] == b[j] {
            out.push(a[i]);
            i += 1;
            j += 1;
        } else if a[i] < b[j] {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
}

#[no_mangle]
pub extern "C" fn query_index_json(ptr: *const u8, len: usize) -> u64 {
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    let Ok(req) = serde_json::from_slice::<QueryReq>(bytes) else {
        return pack_bytes(b"{\"error\":\"invalid_query\"}".to_vec());
    };
    let out = LOADED_INDEX.with(|cell| {
        let borrow = cell.borrow();
        let Some(idx) = borrow.as_ref() else {
            return b"{\"error\":\"index_not_loaded\"}".to_vec();
        };
        if req.groups.is_empty() {
            return serde_json::to_vec(&QueryResp {
                doc_ids: Vec::new(),
                total_hits: 0,
                doc_count: idx.doc_count,
            })
            .unwrap_or_default();
        }
        let mut group_lists: Vec<Vec<u32>> = Vec::with_capacity(req.groups.len());
        for group in &req.groups {
            let mut variant_lists: Vec<Vec<u32>> = Vec::with_capacity(group.len());
            for variant in group {
                for tok in tokenize(variant) {
                    let list = lookup_term_postings(idx, &tok);
                    if !list.is_empty() {
                        variant_lists.push(list);
                    }
                }
            }
            let u = union_sorted(variant_lists);
            if u.is_empty() {
                return serde_json::to_vec(&QueryResp {
                    doc_ids: Vec::new(),
                    total_hits: 0,
                    doc_count: idx.doc_count,
                })
                .unwrap_or_default();
            }
            group_lists.push(u);
        }
        group_lists.sort_by_key(|l| l.len());
        let mut acc = group_lists.remove(0);
        for next in &group_lists {
            acc = intersect_sorted(&acc, next);
            if acc.is_empty() {
                break;
            }
        }
        if let Some(fam) = req.family {
            acc.retain(|&id| idx.families.get(id as usize).copied() == Some(fam));
        }
        let total_hits = acc.len();
        if let Some(lim) = req.limit {
            if acc.len() > lim {
                acc.truncate(lim);
            }
        }
        serde_json::to_vec(&QueryResp {
            doc_ids: acc,
            total_hits,
            doc_count: idx.doc_count,
        })
        .unwrap_or_default()
    });
    pack_bytes(out)
}
