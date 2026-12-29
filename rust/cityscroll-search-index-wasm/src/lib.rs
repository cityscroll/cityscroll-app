//! Compact delta-varint binary inverted index in Rust/WASM (`cityscroll.search_index.v1`, Pilot D).
//!
//! Binary layout (`CSIX` v2):
//!   Header (16 bytes): [magic "CSIX" u32 LE, version u32 LE = 2, doc_count u32 LE, term_count u32 LE]
//!   Family table (`doc_count` bytes): u8 family_id per doc_id
//!   Ordinal table: varint family-local ordinal per doc_id
//!   Length table: varint token count per doc_id
//!   Term directory (`term_count` entries, sorted lexicographically by UTF-8 term):
//!     [term_len u16 LE, term_bytes, postings_offset u32 LE, postings_len u32 LE]
//!   Postings blob: per term, sorted postings of
//!     [doc_id delta varint, tf varint, tf position deltas (varint each)]
//!
//! Ranking matches SQLite FTS5 `bm25()` over the same corpus (single indexed
//! column, k1=1.2, b=0.75, non-positive IDF clamped to 1e-6) and truncates only
//! after ordering by score, family-local ordinal, then document id.

use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::HashMap;
use std::slice;

const MAGIC: u32 = 0x58495343; // "CSIX"
const VERSION: u32 = 2;
const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;

// Canonical NFD diacritic fold for Latin letters whose decomposition is one
// ASCII base letter plus combining marks, matching unicode61 remove_diacritics 2.
const DIACRITIC_FOLD: &[(u32, u32)] = &[
    (0xc0, 0x61), (0xc1, 0x61), (0xc2, 0x61), (0xc3, 0x61), (0xc4, 0x61), (0xc5, 0x61), (0xc7, 0x63), (0xc8, 0x65),
    (0xc9, 0x65), (0xca, 0x65), (0xcb, 0x65), (0xcc, 0x69), (0xcd, 0x69), (0xce, 0x69), (0xcf, 0x69), (0xd1, 0x6e),
    (0xd2, 0x6f), (0xd3, 0x6f), (0xd4, 0x6f), (0xd5, 0x6f), (0xd6, 0x6f), (0xd9, 0x75), (0xda, 0x75), (0xdb, 0x75),
    (0xdc, 0x75), (0xdd, 0x79), (0xe0, 0x61), (0xe1, 0x61), (0xe2, 0x61), (0xe3, 0x61), (0xe4, 0x61), (0xe5, 0x61),
    (0xe7, 0x63), (0xe8, 0x65), (0xe9, 0x65), (0xea, 0x65), (0xeb, 0x65), (0xec, 0x69), (0xed, 0x69), (0xee, 0x69),
    (0xef, 0x69), (0xf1, 0x6e), (0xf2, 0x6f), (0xf3, 0x6f), (0xf4, 0x6f), (0xf5, 0x6f), (0xf6, 0x6f), (0xf9, 0x75),
    (0xfa, 0x75), (0xfb, 0x75), (0xfc, 0x75), (0xfd, 0x79), (0xff, 0x79), (0x100, 0x61), (0x101, 0x61), (0x102, 0x61),
    (0x103, 0x61), (0x104, 0x61), (0x105, 0x61), (0x106, 0x63), (0x107, 0x63), (0x108, 0x63), (0x109, 0x63), (0x10a, 0x63),
    (0x10b, 0x63), (0x10c, 0x63), (0x10d, 0x63), (0x10e, 0x64), (0x10f, 0x64), (0x112, 0x65), (0x113, 0x65), (0x114, 0x65),
    (0x115, 0x65), (0x116, 0x65), (0x117, 0x65), (0x118, 0x65), (0x119, 0x65), (0x11a, 0x65), (0x11b, 0x65), (0x11c, 0x67),
    (0x11d, 0x67), (0x11e, 0x67), (0x11f, 0x67), (0x120, 0x67), (0x121, 0x67), (0x122, 0x67), (0x123, 0x67), (0x124, 0x68),
    (0x125, 0x68), (0x128, 0x69), (0x129, 0x69), (0x12a, 0x69), (0x12b, 0x69), (0x12c, 0x69), (0x12d, 0x69), (0x12e, 0x69),
    (0x12f, 0x69), (0x130, 0x69), (0x134, 0x6a), (0x135, 0x6a), (0x136, 0x6b), (0x137, 0x6b), (0x139, 0x6c), (0x13a, 0x6c),
    (0x13b, 0x6c), (0x13c, 0x6c), (0x13d, 0x6c), (0x13e, 0x6c), (0x143, 0x6e), (0x144, 0x6e), (0x145, 0x6e), (0x146, 0x6e),
    (0x147, 0x6e), (0x148, 0x6e), (0x14c, 0x6f), (0x14d, 0x6f), (0x14e, 0x6f), (0x14f, 0x6f), (0x150, 0x6f), (0x151, 0x6f),
    (0x154, 0x72), (0x155, 0x72), (0x156, 0x72), (0x157, 0x72), (0x158, 0x72), (0x159, 0x72), (0x15a, 0x73), (0x15b, 0x73),
    (0x15c, 0x73), (0x15d, 0x73), (0x15e, 0x73), (0x15f, 0x73), (0x160, 0x73), (0x161, 0x73), (0x162, 0x74), (0x163, 0x74),
    (0x164, 0x74), (0x165, 0x74), (0x168, 0x75), (0x169, 0x75), (0x16a, 0x75), (0x16b, 0x75), (0x16c, 0x75), (0x16d, 0x75),
    (0x16e, 0x75), (0x16f, 0x75), (0x170, 0x75), (0x171, 0x75), (0x172, 0x75), (0x173, 0x75), (0x174, 0x77), (0x175, 0x77),
    (0x176, 0x79), (0x177, 0x79), (0x178, 0x79), (0x179, 0x7a), (0x17a, 0x7a), (0x17b, 0x7a), (0x17c, 0x7a), (0x17d, 0x7a),
    (0x17e, 0x7a), (0x1a0, 0x6f), (0x1a1, 0x6f), (0x1af, 0x75), (0x1b0, 0x75), (0x1cd, 0x61), (0x1ce, 0x61), (0x1cf, 0x69),
    (0x1d0, 0x69), (0x1d1, 0x6f), (0x1d2, 0x6f), (0x1d3, 0x75), (0x1d4, 0x75), (0x1d5, 0x75), (0x1d6, 0x75), (0x1d7, 0x75),
    (0x1d8, 0x75), (0x1d9, 0x75), (0x1da, 0x75), (0x1db, 0x75), (0x1dc, 0x75), (0x1de, 0x61), (0x1df, 0x61), (0x1e0, 0x61),
    (0x1e1, 0x61), (0x1e6, 0x67), (0x1e7, 0x67), (0x1e8, 0x6b), (0x1e9, 0x6b), (0x1ea, 0x6f), (0x1eb, 0x6f), (0x1ec, 0x6f),
    (0x1ed, 0x6f), (0x1f0, 0x6a), (0x1f4, 0x67), (0x1f5, 0x67), (0x1f8, 0x6e), (0x1f9, 0x6e), (0x1fa, 0x61), (0x1fb, 0x61),
    (0x200, 0x61), (0x201, 0x61), (0x202, 0x61), (0x203, 0x61), (0x204, 0x65), (0x205, 0x65), (0x206, 0x65), (0x207, 0x65),
    (0x208, 0x69), (0x209, 0x69), (0x20a, 0x69), (0x20b, 0x69), (0x20c, 0x6f), (0x20d, 0x6f), (0x20e, 0x6f), (0x20f, 0x6f),
    (0x210, 0x72), (0x211, 0x72), (0x212, 0x72), (0x213, 0x72), (0x214, 0x75), (0x215, 0x75), (0x216, 0x75), (0x217, 0x75),
    (0x218, 0x73), (0x219, 0x73), (0x21a, 0x74), (0x21b, 0x74), (0x21e, 0x68), (0x21f, 0x68), (0x226, 0x61), (0x227, 0x61),
    (0x228, 0x65), (0x229, 0x65), (0x22a, 0x6f), (0x22b, 0x6f), (0x22c, 0x6f), (0x22d, 0x6f), (0x22e, 0x6f), (0x22f, 0x6f),
    (0x230, 0x6f), (0x231, 0x6f), (0x232, 0x79), (0x233, 0x79), (0x1e00, 0x61), (0x1e01, 0x61), (0x1e02, 0x62), (0x1e03, 0x62),
    (0x1e04, 0x62), (0x1e05, 0x62), (0x1e06, 0x62), (0x1e07, 0x62), (0x1e08, 0x63), (0x1e09, 0x63), (0x1e0a, 0x64), (0x1e0b, 0x64),
    (0x1e0c, 0x64), (0x1e0d, 0x64), (0x1e0e, 0x64), (0x1e0f, 0x64), (0x1e10, 0x64), (0x1e11, 0x64), (0x1e12, 0x64), (0x1e13, 0x64),
    (0x1e14, 0x65), (0x1e15, 0x65), (0x1e16, 0x65), (0x1e17, 0x65), (0x1e18, 0x65), (0x1e19, 0x65), (0x1e1a, 0x65), (0x1e1b, 0x65),
    (0x1e1c, 0x65), (0x1e1d, 0x65), (0x1e1e, 0x66), (0x1e1f, 0x66), (0x1e20, 0x67), (0x1e21, 0x67), (0x1e22, 0x68), (0x1e23, 0x68),
    (0x1e24, 0x68), (0x1e25, 0x68), (0x1e26, 0x68), (0x1e27, 0x68), (0x1e28, 0x68), (0x1e29, 0x68), (0x1e2a, 0x68), (0x1e2b, 0x68),
    (0x1e2c, 0x69), (0x1e2d, 0x69), (0x1e2e, 0x69), (0x1e2f, 0x69), (0x1e30, 0x6b), (0x1e31, 0x6b), (0x1e32, 0x6b), (0x1e33, 0x6b),
    (0x1e34, 0x6b), (0x1e35, 0x6b), (0x1e36, 0x6c), (0x1e37, 0x6c), (0x1e38, 0x6c), (0x1e39, 0x6c), (0x1e3a, 0x6c), (0x1e3b, 0x6c),
    (0x1e3c, 0x6c), (0x1e3d, 0x6c), (0x1e3e, 0x6d), (0x1e3f, 0x6d), (0x1e40, 0x6d), (0x1e41, 0x6d), (0x1e42, 0x6d), (0x1e43, 0x6d),
    (0x1e44, 0x6e), (0x1e45, 0x6e), (0x1e46, 0x6e), (0x1e47, 0x6e), (0x1e48, 0x6e), (0x1e49, 0x6e), (0x1e4a, 0x6e), (0x1e4b, 0x6e),
    (0x1e4c, 0x6f), (0x1e4d, 0x6f), (0x1e4e, 0x6f), (0x1e4f, 0x6f), (0x1e50, 0x6f), (0x1e51, 0x6f), (0x1e52, 0x6f), (0x1e53, 0x6f),
    (0x1e54, 0x70), (0x1e55, 0x70), (0x1e56, 0x70), (0x1e57, 0x70), (0x1e58, 0x72), (0x1e59, 0x72), (0x1e5a, 0x72), (0x1e5b, 0x72),
    (0x1e5c, 0x72), (0x1e5d, 0x72), (0x1e5e, 0x72), (0x1e5f, 0x72), (0x1e60, 0x73), (0x1e61, 0x73), (0x1e62, 0x73), (0x1e63, 0x73),
    (0x1e64, 0x73), (0x1e65, 0x73), (0x1e66, 0x73), (0x1e67, 0x73), (0x1e68, 0x73), (0x1e69, 0x73), (0x1e6a, 0x74), (0x1e6b, 0x74),
    (0x1e6c, 0x74), (0x1e6d, 0x74), (0x1e6e, 0x74), (0x1e6f, 0x74), (0x1e70, 0x74), (0x1e71, 0x74), (0x1e72, 0x75), (0x1e73, 0x75),
    (0x1e74, 0x75), (0x1e75, 0x75), (0x1e76, 0x75), (0x1e77, 0x75), (0x1e78, 0x75), (0x1e79, 0x75), (0x1e7a, 0x75), (0x1e7b, 0x75),
    (0x1e7c, 0x76), (0x1e7d, 0x76), (0x1e7e, 0x76), (0x1e7f, 0x76), (0x1e80, 0x77), (0x1e81, 0x77), (0x1e82, 0x77), (0x1e83, 0x77),
    (0x1e84, 0x77), (0x1e85, 0x77), (0x1e86, 0x77), (0x1e87, 0x77), (0x1e88, 0x77), (0x1e89, 0x77), (0x1e8a, 0x78), (0x1e8b, 0x78),
    (0x1e8c, 0x78), (0x1e8d, 0x78), (0x1e8e, 0x79), (0x1e8f, 0x79), (0x1e90, 0x7a), (0x1e91, 0x7a), (0x1e92, 0x7a), (0x1e93, 0x7a),
    (0x1e94, 0x7a), (0x1e95, 0x7a), (0x1e96, 0x68), (0x1e97, 0x74), (0x1e98, 0x77), (0x1e99, 0x79), (0x1ea0, 0x61), (0x1ea1, 0x61),
    (0x1ea2, 0x61), (0x1ea3, 0x61), (0x1ea4, 0x61), (0x1ea5, 0x61), (0x1ea6, 0x61), (0x1ea7, 0x61), (0x1ea8, 0x61), (0x1ea9, 0x61),
    (0x1eaa, 0x61), (0x1eab, 0x61), (0x1eac, 0x61), (0x1ead, 0x61), (0x1eae, 0x61), (0x1eaf, 0x61), (0x1eb0, 0x61), (0x1eb1, 0x61),
    (0x1eb2, 0x61), (0x1eb3, 0x61), (0x1eb4, 0x61), (0x1eb5, 0x61), (0x1eb6, 0x61), (0x1eb7, 0x61), (0x1eb8, 0x65), (0x1eb9, 0x65),
    (0x1eba, 0x65), (0x1ebb, 0x65), (0x1ebc, 0x65), (0x1ebd, 0x65), (0x1ebe, 0x65), (0x1ebf, 0x65), (0x1ec0, 0x65), (0x1ec1, 0x65),
    (0x1ec2, 0x65), (0x1ec3, 0x65), (0x1ec4, 0x65), (0x1ec5, 0x65), (0x1ec6, 0x65), (0x1ec7, 0x65), (0x1ec8, 0x69), (0x1ec9, 0x69),
    (0x1eca, 0x69), (0x1ecb, 0x69), (0x1ecc, 0x6f), (0x1ecd, 0x6f), (0x1ece, 0x6f), (0x1ecf, 0x6f), (0x1ed0, 0x6f), (0x1ed1, 0x6f),
    (0x1ed2, 0x6f), (0x1ed3, 0x6f), (0x1ed4, 0x6f), (0x1ed5, 0x6f), (0x1ed6, 0x6f), (0x1ed7, 0x6f), (0x1ed8, 0x6f), (0x1ed9, 0x6f),
    (0x1eda, 0x6f), (0x1edb, 0x6f), (0x1edc, 0x6f), (0x1edd, 0x6f), (0x1ede, 0x6f), (0x1edf, 0x6f), (0x1ee0, 0x6f), (0x1ee1, 0x6f),
    (0x1ee2, 0x6f), (0x1ee3, 0x6f), (0x1ee4, 0x75), (0x1ee5, 0x75), (0x1ee6, 0x75), (0x1ee7, 0x75), (0x1ee8, 0x75), (0x1ee9, 0x75),
    (0x1eea, 0x75), (0x1eeb, 0x75), (0x1eec, 0x75), (0x1eed, 0x75), (0x1eee, 0x75), (0x1eef, 0x75), (0x1ef0, 0x75), (0x1ef1, 0x75),
    (0x1ef2, 0x79), (0x1ef3, 0x79), (0x1ef4, 0x79), (0x1ef5, 0x79), (0x1ef6, 0x79), (0x1ef7, 0x79), (0x1ef8, 0x79), (0x1ef9, 0x79),
    (0x212b, 0x61),
];

fn fold_diacritic(c: char) -> Option<char> {
    let cp = c as u32;
    if cp < 0x80 {
        return None;
    }
    DIACRITIC_FOLD
        .binary_search_by_key(&cp, |&(from, _)| from)
        .ok()
        .and_then(|idx| char::from_u32(DIACRITIC_FOLD[idx].1))
}

fn is_combining_mark(c: char) -> bool {
    let cp = c as u32;
    (0x0300..=0x036f).contains(&cp)
        || (0x1ab0..=0x1aff).contains(&cp)
        || (0x1dc0..=0x1dff).contains(&cp)
        || (0x20d0..=0x20ff).contains(&cp)
        || (0xfe20..=0xfe2f).contains(&cp)
}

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

fn push_folded(out: &mut String, c: char) {
    if is_combining_mark(c) {
        return;
    }
    if let Some(mapped) = fold_diacritic(c) {
        out.push(mapped);
    } else {
        out.push(c);
    }
}

fn tokenize(text: &str) -> Vec<String> {
    let mut toks = Vec::new();
    if text.is_ascii() {
        let bytes = text.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            while i < bytes.len() && !bytes[i].is_ascii_alphanumeric() {
                i += 1;
            }
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_alphanumeric() {
                i += 1;
            }
            if i > start {
                let mut s = String::with_capacity(i - start);
                for &b in &bytes[start..i] {
                    s.push(b.to_ascii_lowercase() as char);
                }
                toks.push(s);
            }
        }
        return toks;
    }
    let mut cur = String::new();
    for ch in text.chars() {
        if is_combining_mark(ch) {
            continue;
        }
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                push_folded(&mut cur, lc);
            }
        } else if !cur.is_empty() {
            toks.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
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

fn decode_varint(bytes: &[u8], i: &mut usize) -> Result<u32, ()> {
    let mut shift = 0u32;
    let mut value = 0u32;
    loop {
        if *i >= bytes.len() {
            return Err(());
        }
        let b = bytes[*i];
        *i += 1;
        let part = (b & 0x7f) as u32;
        if shift == 28 {
            if part > 0x0f {
                return Err(());
            }
            value |= part << shift;
        } else {
            value |= part << shift;
        }
        if (b & 0x80) == 0 {
            return Ok(value);
        }
        shift += 7;
        if shift > 28 {
            return Err(());
        }
    }
}

#[derive(Clone)]
struct Posting {
    doc_id: u32,
    tf: u32,
    positions: Vec<u32>,
}

fn decode_postings_doc_tf(bytes: &[u8], doc_count: u32) -> Result<Vec<(u32, u32)>, ()> {
    let mut out = Vec::new();
    let mut prev_doc = 0u32;
    let mut i = 0usize;
    while i < bytes.len() {
        let delta = decode_varint(bytes, &mut i)?;
        let doc_id = prev_doc.checked_add(delta).ok_or(())?;
        if doc_id >= doc_count {
            return Err(());
        }
        if !out.is_empty() && doc_id <= prev_doc {
            return Err(());
        }
        let tf = decode_varint(bytes, &mut i)?;
        if tf == 0 {
            return Err(());
        }
        if tf as usize > bytes.len().saturating_sub(i) {
            return Err(());
        }
        let mut prev_pos = 0u32;
        for slot in 0..tf {
            let delta_pos = decode_varint(bytes, &mut i)?;
            let pos = prev_pos.checked_add(delta_pos).ok_or(())?;
            if slot > 0 && pos <= prev_pos {
                return Err(());
            }
            prev_pos = pos;
        }
        out.push((doc_id, tf));
        prev_doc = doc_id;
    }
    Ok(out)
}

fn decode_postings(bytes: &[u8], doc_count: u32) -> Result<Vec<Posting>, ()> {
    let mut out = Vec::new();
    let mut prev_doc = 0u32;
    let mut i = 0usize;
    while i < bytes.len() {
        let delta = decode_varint(bytes, &mut i)?;
        let doc_id = prev_doc.checked_add(delta).ok_or(())?;
        if doc_id >= doc_count {
            return Err(());
        }
        if !out.is_empty() && doc_id <= prev_doc {
            return Err(());
        }
        let tf = decode_varint(bytes, &mut i)?;
        if tf == 0 {
            return Err(());
        }
        if tf as usize > bytes.len().saturating_sub(i) {
            return Err(());
        }
        let mut positions = Vec::with_capacity(tf as usize);
        let mut prev_pos = 0u32;
        for slot in 0..tf {
            let delta_pos = decode_varint(bytes, &mut i)?;
            let pos = prev_pos.checked_add(delta_pos).ok_or(())?;
            if slot > 0 && pos <= prev_pos {
                return Err(());
            }
            positions.push(pos);
            prev_pos = pos;
        }
        out.push(Posting { doc_id, tf, positions });
        prev_doc = doc_id;
    }
    Ok(out)
}

struct LoadedIndex {
    doc_count: u32,
    families: Vec<u8>,
    ordinals: Vec<u32>,
    doc_lengths: Vec<u32>,
    total_tokens: u64,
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
    let mut ordinals: Vec<u32> = Vec::with_capacity(docs.len());
    let mut doc_lengths: Vec<u32> = Vec::with_capacity(docs.len());
    let mut next_ordinal: HashMap<u8, u32> = HashMap::new();
    let mut postings_map: HashMap<String, Vec<Posting>> = HashMap::new();

    for (doc_id, d) in docs.iter().enumerate() {
        families.push(d.family);
        let ordinal = next_ordinal.entry(d.family).or_insert(0);
        ordinals.push(*ordinal);
        *ordinal = ordinal.saturating_add(1);

        let toks = tokenize(&d.text);
        doc_lengths.push(toks.len() as u32);
        let mut positions_by_term: HashMap<String, Vec<u32>> = HashMap::with_capacity(toks.len());
        for (pos, tok) in toks.into_iter().enumerate() {
            positions_by_term
                .entry(tok)
                .or_default()
                .push(pos as u32);
        }
        for (term, positions) in positions_by_term {
            postings_map.entry(term).or_default().push(Posting {
                doc_id: doc_id as u32,
                tf: positions.len() as u32,
                positions,
            });
        }
    }

    let mut sorted_terms: Vec<(String, Vec<Posting>)> = postings_map.into_iter().collect();
    sorted_terms.sort_unstable_by(|a, b| a.0.cmp(&b.0));

    let mut meta_blob: Vec<u8> = Vec::new();
    for &ordinal in &ordinals {
        encode_varint(ordinal, &mut meta_blob);
    }
    for &dl in &doc_lengths {
        encode_varint(dl, &mut meta_blob);
    }

    let mut postings_blob: Vec<u8> = Vec::new();
    let mut dir_bytes: Vec<u8> = Vec::new();
    let term_count = sorted_terms.len() as u32;

    for (term, list) in &sorted_terms {
        let start = postings_blob.len() as u32;
        let mut prev_doc = 0u32;
        for posting in list {
            encode_varint(posting.doc_id - prev_doc, &mut postings_blob);
            prev_doc = posting.doc_id;
            encode_varint(posting.tf, &mut postings_blob);
            let mut prev_pos = 0u32;
            for &pos in &posting.positions {
                encode_varint(pos - prev_pos, &mut postings_blob);
                prev_pos = pos;
            }
        }
        let plen = (postings_blob.len() as u32) - start;
        let tb = term.as_bytes();
        let tlen = tb.len().min(u16::MAX as usize) as u16;
        dir_bytes.extend_from_slice(&tlen.to_le_bytes());
        dir_bytes.extend_from_slice(&tb[..tlen as usize]);
        dir_bytes.extend_from_slice(&start.to_le_bytes());
        dir_bytes.extend_from_slice(&plen.to_le_bytes());
    }

    let mut out = Vec::with_capacity(
        16 + families.len() + meta_blob.len() + dir_bytes.len() + postings_blob.len(),
    );
    out.extend_from_slice(&MAGIC.to_le_bytes());
    out.extend_from_slice(&VERSION.to_le_bytes());
    out.extend_from_slice(&doc_count.to_le_bytes());
    out.extend_from_slice(&term_count.to_le_bytes());
    out.extend_from_slice(&families);
    out.extend_from_slice(&meta_blob);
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
    let fam_end = match pos.checked_add(doc_count as usize) {
        Some(v) if v <= bytes.len() => v,
        _ => return 3,
    };
    let families = bytes[pos..fam_end].to_vec();
    pos = fam_end;

    let mut ordinals = Vec::with_capacity(doc_count as usize);
    for _ in 0..doc_count {
        match decode_varint(bytes, &mut pos) {
            Ok(v) => ordinals.push(v),
            Err(_) => return 6,
        }
    }
    let mut doc_lengths = Vec::with_capacity(doc_count as usize);
    let mut total_tokens = 0u64;
    for _ in 0..doc_count {
        match decode_varint(bytes, &mut pos) {
            Ok(v) => {
                doc_lengths.push(v);
                total_tokens = total_tokens.saturating_add(v as u64);
            }
            Err(_) => return 6,
        }
    }

    if term_count as usize > bytes.len().saturating_sub(pos) / 10 {
        return 4;
    }
    let mut terms: Vec<(String, u32, u32)> = Vec::with_capacity(term_count as usize);
    for _ in 0..term_count {
        if pos + 2 > bytes.len() {
            return 4;
        }
        let tlen = u16::from_le_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        pos += 2;
        if pos.checked_add(tlen).map(|v| v + 8).map(|v| v > bytes.len()).unwrap_or(true) {
            return 4;
        }
        let Ok(term) = std::str::from_utf8(&bytes[pos..pos + tlen]) else {
            return 5;
        };
        pos += tlen;
        let p_off = u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]);
        let p_len = u32::from_le_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]]);
        pos += 8;
        let term_str = term.to_string();
        if let Some((last, _, _)) = terms.last() {
            if term_str.as_str() <= last.as_str() {
                return 7;
            }
        }
        terms.push((term_str, p_off, p_len));
    }
    let postings = bytes[pos..].to_vec();
    for (_, p_off, p_len) in &terms {
        let end = match (*p_off as usize).checked_add(*p_len as usize) {
            Some(v) => v,
            None => return 8,
        };
        if end > postings.len() {
            return 8;
        }
    }

    LOADED_INDEX.with(|cell| {
        *cell.borrow_mut() = Some(LoadedIndex {
            doc_count,
            families,
            ordinals,
            doc_lengths,
            total_tokens,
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

fn lookup_term_slice<'a>(idx: &'a LoadedIndex, term: &str) -> Result<Option<&'a [u8]>, ()> {
    let pos = if term.is_ascii() && term.bytes().all(|b| !b.is_ascii_uppercase()) {
        idx.terms.binary_search_by(|(t, _, _)| t.as_str().cmp(term))
    } else {
        let mut out = String::with_capacity(term.len());
        for ch in term.chars() {
            if is_combining_mark(ch) {
                continue;
            }
            for lc in ch.to_lowercase() {
                push_folded(&mut out, lc);
            }
        }
        idx.terms
            .binary_search_by(|(t, _, _)| t.as_str().cmp(out.as_str()))
    };
    if let Ok(pos) = pos {
        let (_, off, len) = &idx.terms[pos];
        let s = *off as usize;
        let e = s.checked_add(*len as usize).ok_or(())?;
        if e > idx.postings.len() {
            return Err(());
        }
        return Ok(Some(&idx.postings[s..e]));
    }
    Ok(None)
}

fn lookup_term_postings(idx: &LoadedIndex, term: &str) -> Result<Vec<Posting>, ()> {
    match lookup_term_slice(idx, term)? {
        Some(slice) => decode_postings(slice, idx.doc_count),
        None => Ok(Vec::new()),
    }
}

fn phrase_matches(idx: &LoadedIndex, phrase: &[String]) -> Result<Vec<(u32, u32)>, ()> {
    if phrase.is_empty() {
        return Ok(Vec::new());
    }
    if phrase.len() == 1 {
        return match lookup_term_slice(idx, &phrase[0])? {
            Some(slice) => decode_postings_doc_tf(slice, idx.doc_count),
            None => Ok(Vec::new()),
        };
    }
    let mut lists: Vec<Vec<Posting>> = Vec::with_capacity(phrase.len());
    for token in phrase {
        let postings = lookup_term_postings(idx, token)?;
        if postings.is_empty() {
            return Ok(Vec::new());
        }
        lists.push(postings);
    }
    let mut cursor = vec![0usize; lists.len()];
    let mut out: Vec<(u32, u32)> = Vec::new();
    loop {
        let mut max_doc: Option<u32> = None;
        for (k, list) in lists.iter().enumerate() {
            if cursor[k] >= list.len() {
                return Ok(out);
            }
            let doc = list[cursor[k]].doc_id;
            max_doc = Some(match max_doc {
                Some(prev) if prev >= doc => prev,
                _ => doc,
            });
        }
        let target = match max_doc {
            Some(v) => v,
            None => return Ok(out),
        };
        let mut equal = true;
        for (k, list) in lists.iter().enumerate() {
            while cursor[k] < list.len() && list[cursor[k]].doc_id < target {
                cursor[k] += 1;
            }
            if cursor[k] >= list.len() {
                return Ok(out);
            }
            if list[cursor[k]].doc_id != target {
                equal = false;
            }
        }
        if !equal {
            continue;
        }
        let first_positions = &lists[0][cursor[0]].positions;
        let mut tf = 0u32;
        'positions: for &p in first_positions {
            for (k, list) in lists.iter().enumerate().skip(1) {
                let target_pos = match p.checked_add(k as u32) {
                    Some(v) => v,
                    None => continue 'positions,
                };
                if list[cursor[k]].positions.binary_search(&target_pos).is_err() {
                    continue 'positions;
                }
            }
            tf += 1;
        }
        if tf > 0 {
            out.push((target, tf));
        }
        for k in 0..lists.len() {
            cursor[k] += 1;
        }
    }
}

#[inline]
fn bm25_idf(n: f64, df: u32) -> f64 {
    let idf_raw = ((n - df as f64 + 0.5) / (df as f64 + 0.5)).ln();
    if idf_raw <= 0.0 { 1e-6 } else { idf_raw }
}

#[inline]
fn bm25_score_with_idf(idf: f64, avgdl: f64, tf: u32, dl: u32) -> f64 {
    let tf_f = tf as f64;
    let dl_f = dl as f64;
    -idf * (tf_f * (BM25_K1 + 1.0)) / (tf_f + BM25_K1 * (1.0 - BM25_B + BM25_B * dl_f / avgdl))
}

fn empty_response(idx: &LoadedIndex) -> Vec<u8> {
    serde_json::to_vec(&QueryResp {
        doc_ids: Vec::new(),
        total_hits: 0,
        doc_count: idx.doc_count,
    })
    .unwrap_or_default()
}

fn intersect_sorted_u32(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() && j < b.len() {
        let av = a[i];
        let bv = b[j];
        if av == bv {
            out.push(av);
            i += 1;
            j += 1;
        } else if av < bv {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
}

fn union_sorted_u32(a: &mut Vec<u32>, b: &[u32]) {
    if b.is_empty() {
        return;
    }
    if a.is_empty() {
        a.extend_from_slice(b);
        return;
    }
    let mut out = Vec::with_capacity(a.len() + b.len());
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() && j < b.len() {
        let av = a[i];
        let bv = b[j];
        if av == bv {
            out.push(av);
            i += 1;
            j += 1;
        } else if av < bv {
            out.push(av);
            i += 1;
        } else {
            out.push(bv);
            j += 1;
        }
    }
    if i < a.len() {
        out.extend_from_slice(&a[i..]);
    }
    if j < b.len() {
        out.extend_from_slice(&b[j..]);
    }
    *a = out;
}

fn run_query(idx: &LoadedIndex, req: &QueryReq) -> Result<Vec<u8>, ()> {
    if req.groups.is_empty() {
        return Ok(empty_response(idx));
    }
    let n = idx.doc_count as f64;
    let valid_bm25 = n > 0.0 && idx.total_tokens > 0;
    let avgdl = if valid_bm25 { idx.total_tokens as f64 / n } else { 1.0 };

    let mut results: Vec<(u32, f64)> = if req.groups.len() == 1 && req.groups[0].len() == 1 {
        // Fast path: single group, single variant -> hits are already unique & sorted by doc_id.
        let tokens = tokenize(&req.groups[0][0]);
        if tokens.is_empty() {
            return Ok(empty_response(idx));
        }
        let hits = phrase_matches(idx, &tokens)?;
        if hits.is_empty() {
            return Ok(empty_response(idx));
        }
        let df = hits.len() as u32;
        let idf = if valid_bm25 { bm25_idf(n, df) } else { 0.0 };
        let mut out = Vec::with_capacity(hits.len());
        for (doc_id, tf) in hits {
            if let Some(fam) = req.family {
                if idx.families.get(doc_id as usize).copied() != Some(fam) {
                    continue;
                }
            }
            let score = if valid_bm25 {
                let dl = idx.doc_lengths.get(doc_id as usize).copied().unwrap_or(0);
                bm25_score_with_idf(idf, avgdl, tf, dl)
            } else {
                0.0
            };
            out.push((doc_id, score));
        }
        out
    } else {
        let mut matched: Option<Vec<u32>> = None;
        let mut scores: HashMap<u32, f64> = HashMap::new();
        for group in &req.groups {
            if group.is_empty() {
                return Ok(empty_response(idx));
            }
            let mut group_docs: Vec<u32> = Vec::new();
            for variant in group {
                let tokens = tokenize(variant);
                if tokens.is_empty() {
                    continue;
                }
                let hits = phrase_matches(idx, &tokens)?;
                if hits.is_empty() {
                    continue;
                }
                let df = hits.len() as u32;
                let idf = if valid_bm25 { bm25_idf(n, df) } else { 0.0 };
                let mut var_docs = Vec::with_capacity(hits.len());
                for (doc_id, tf) in hits {
                    if let Some(fam) = req.family {
                        if idx.families.get(doc_id as usize).copied() != Some(fam) {
                            continue;
                        }
                    }
                    var_docs.push(doc_id);
                    let contribution = if valid_bm25 {
                        let dl = idx.doc_lengths.get(doc_id as usize).copied().unwrap_or(0);
                        bm25_score_with_idf(idf, avgdl, tf, dl)
                    } else {
                        0.0
                    };
                    *scores.entry(doc_id).or_insert(0.0) += contribution;
                }
                union_sorted_u32(&mut group_docs, &var_docs);
            }
            if group_docs.is_empty() {
                return Ok(empty_response(idx));
            }
            matched = Some(match matched {
                None => group_docs,
                Some(prev) => intersect_sorted_u32(&prev, &group_docs),
            });
            if matched.as_ref().map(|v| v.is_empty()).unwrap_or(false) {
                return Ok(empty_response(idx));
            }
        }
        matched
            .unwrap_or_default()
            .into_iter()
            .map(|doc_id| (doc_id, *scores.get(&doc_id).unwrap_or(&0.0)))
            .collect()
    };

    let cmp = |a: &(u32, f64), b: &(u32, f64)| {
        a.1.total_cmp(&b.1)
            .then_with(|| {
                let ord_a = idx.ordinals.get(a.0 as usize).copied().unwrap_or(u32::MAX);
                let ord_b = idx.ordinals.get(b.0 as usize).copied().unwrap_or(u32::MAX);
                ord_a.cmp(&ord_b)
            })
            .then_with(|| a.0.cmp(&b.0))
    };
    let total_hits = results.len();
    if let Some(limit) = req.limit {
        if limit == 0 {
            results.clear();
        } else if results.len() > limit {
            results.select_nth_unstable_by(limit, cmp);
            results.truncate(limit);
            results.sort_unstable_by(cmp);
        } else {
            results.sort_unstable_by(cmp);
        }
    } else {
        results.sort_unstable_by(cmp);
    }
    let doc_ids: Vec<u32> = results.into_iter().map(|(doc_id, _)| doc_id).collect();
    Ok(serde_json::to_vec(&QueryResp {
        doc_ids,
        total_hits,
        doc_count: idx.doc_count,
    })
    .unwrap_or_default())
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
        match run_query(idx, &req) {
            Ok(v) => v,
            Err(_) => b"{\"error\":\"corrupt_index\"}".to_vec(),
        }
    });
    pack_bytes(out)
}

#[cfg(test)]
mod tests;
