//! Host-target tests for the compact search index.
//!
//! The wasm entry points return a pointer in the high 32 bits of a `u64`.
//! That is a real pointer in wasm32 and a truncated address on the host, so
//! these tests never dereference it. They read only the packed length, and
//! they query through `load_index_bin` plus the in-process ranker.
//!
//! Expected rankings are hand-worked from the documented FTS5 order (score
//! ascending, then family-local ordinal, then document id; k1 = 1.2, b = 0.75,
//! non-positive IDF clamped to 1e-6). Token expectations use the documented
//! one-letter diacritic fold. Fixture text is read from `test/fixtures`.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;

fn push_varint(mut value: u32, out: &mut Vec<u8>) {
    while value >= 0x80 {
        out.push(((value as u8) & 0x7f) | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

/// CSIX bytes from already-normalized tokens, written from the documented
/// layout rather than from `build_index_bin`.
fn spec_index(docs: &[(u8, &[&str])]) -> Vec<u8> {
    let doc_count = docs.len() as u32;
    let mut families = Vec::with_capacity(docs.len());
    let mut ordinals = Vec::with_capacity(docs.len());
    let mut lengths = Vec::with_capacity(docs.len());
    let mut next_ordinal: BTreeMap<u8, u32> = BTreeMap::new();
    let mut postings: BTreeMap<String, Vec<(u32, Vec<u32>)>> = BTreeMap::new();

    for (doc_id, (family, tokens)) in docs.iter().enumerate() {
        families.push(*family);
        let ordinal = next_ordinal.entry(*family).or_insert(0);
        ordinals.push(*ordinal);
        *ordinal = ordinal.saturating_add(1);
        lengths.push(tokens.len() as u32);
        let mut positions: BTreeMap<String, Vec<u32>> = BTreeMap::new();
        for (pos, token) in tokens.iter().enumerate() {
            positions.entry((*token).to_string()).or_default().push(pos as u32);
        }
        for (term, positions) in positions {
            postings.entry(term).or_default().push((doc_id as u32, positions));
        }
    }

    let mut out = Vec::new();
    out.extend_from_slice(&u32::from_le_bytes(*b"CSIX").to_le_bytes());
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&doc_count.to_le_bytes());
    out.extend_from_slice(&(postings.len() as u32).to_le_bytes());
    out.extend_from_slice(&families);
    for ordinal in &ordinals {
        push_varint(*ordinal, &mut out);
    }
    for length in &lengths {
        push_varint(*length, &mut out);
    }

    let mut postings_blob = Vec::new();
    let mut directory = Vec::new();
    for (term, list) in &postings {
        let start = postings_blob.len() as u32;
        let mut prev_doc = 0u32;
        for (doc_id, positions) in list {
            push_varint(doc_id - prev_doc, &mut postings_blob);
            prev_doc = *doc_id;
            push_varint(positions.len() as u32, &mut postings_blob);
            let mut prev_pos = 0u32;
            for pos in positions {
                push_varint(pos - prev_pos, &mut postings_blob);
                prev_pos = *pos;
            }
        }
        let plen = (postings_blob.len() as u32) - start;
        let bytes = term.as_bytes();
        directory.extend_from_slice(&(bytes.len() as u16).to_le_bytes());
        directory.extend_from_slice(bytes);
        directory.extend_from_slice(&start.to_le_bytes());
        directory.extend_from_slice(&plen.to_le_bytes());
    }
    out.extend_from_slice(&directory);
    out.extend_from_slice(&postings_blob);
    out
}

fn packed_len(docs: &Value) -> usize {
    let bytes = serde_json::to_vec(docs).expect("docs json");
    (super::build_index_bin(bytes.as_ptr(), bytes.len()) & 0xffff_ffff) as usize
}

fn query_loaded(index: &[u8], request: &Value) -> Value {
    assert_eq!(super::load_index_bin(index.as_ptr(), index.len()), 0, "spec index should load");
    let bytes = serde_json::to_vec(request).expect("query json");
    let request: super::QueryReq = serde_json::from_slice(&bytes).expect("query shape");
    let out = super::LOADED_INDEX.with(|cell| {
        let borrow = cell.borrow();
        let idx = borrow.as_ref().expect("index loaded");
        super::run_query(idx, &request).unwrap_or_else(|_| b"{\"error\":\"corrupt_index\"}".to_vec())
    });
    serde_json::from_slice(&out).expect("query json")
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn read_fixture(relative: &str) -> Value {
    let path = repo_root().join(relative);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|err| panic!("read {}: {err}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|err| panic!("parse {}: {err}", path.display()))
}

#[test]
fn empty_and_malformed_builds_report_length_without_panicking() {
    assert_eq!(packed_len(&json!([])), 16, "an empty corpus is the 16-byte header");
    assert_eq!(packed_len(&json!("not-an-array")), 0);
    assert_eq!(packed_len(&json!({"family": 0, "text": "orphan"})), 0);
    assert_eq!(packed_len(&json!([{"text": "missing family"}])), 0);
    assert_eq!(packed_len(&json!([{"family": 0}])), 0);

    let empty = spec_index(&[]);
    assert_eq!(empty.len(), 16);
    assert_eq!(&empty[0..4], b"CSIX");
    let response = query_loaded(&empty, &json!({"groups": [["zinc"]]}));
    assert_eq!(response["doc_ids"], json!([]));
    assert_eq!(response["total_hits"], 0);
    assert_eq!(response["doc_count"], 0);
}

#[test]
fn builder_length_matches_the_documented_layout() {
    let spec = spec_index(&[(0, &["cafe"]), (0, &["cafe", "au", "lait"])]);
    let built = packed_len(&json!([
        {"family": 0, "text": "Café"},
        {"family": 0, "text": "cafe au lait"}
    ]));
    assert_eq!(built, spec.len(), "folded Café occupies the same index as the token cafe");

    let combining = packed_len(&json!([{"family": 0, "text": "Cafe\u{0301}"}]));
    let folded = spec_index(&[(0, &["cafe"])]);
    assert_eq!(combining, folded.len());

    let ae = packed_len(&json!([{"family": 0, "text": "æther"}]));
    assert_eq!(ae, spec_index(&[(0, &["æther"])]).len(), "æ is kept as its own token");
}

#[test]
fn empty_text_and_empty_groups_match_nothing() {
    let index = spec_index(&[(0, &[]), (0, &[])]);
    assert_eq!(packed_len(&json!([
        {"family": 0, "text": ""},
        {"family": 0, "text": "   "}
    ])), index.len());
    let response = query_loaded(&index, &json!({"groups": []}));
    assert_eq!(response["doc_ids"], json!([]));
    assert_eq!(response["total_hits"], 0);
    assert_eq!(response["doc_count"], 2);
    assert_eq!(query_loaded(&index, &json!({"groups": [[]]}))["total_hits"], 0);
    assert_eq!(query_loaded(&index, &json!({"groups": [["   "]]}))["total_hits"], 0);
}

fn query_payload_len(bytes: &[u8]) -> usize {
    (super::query_index_json(bytes.as_ptr(), bytes.len()) & 0xffff_ffff) as usize
}

#[test]
fn malformed_input_returns_an_error_and_does_not_panic() {
    let invalid = std::thread::spawn(|| query_payload_len(b"\xff\xfe{"))
        .join()
        .expect("invalid query thread");
    assert_eq!(invalid, br#"{"error":"invalid_query"}"#.len());

    let missing = std::thread::spawn(|| query_payload_len(br#"{"groups":[["zinc"]]}"#))
        .join()
        .expect("unloaded query thread");
    assert_eq!(missing, br#"{"error":"index_not_loaded"}"#.len());

    assert_ne!(super::load_index_bin([0, 1, 2, 3].as_ptr(), 4), 0);
    let mut bad_magic = vec![0u8; 16];
    bad_magic[4] = 2;
    assert_ne!(super::load_index_bin(bad_magic.as_ptr(), bad_magic.len()), 0);

    let mut corrupt = spec_index(&[(0, &["a"])]);
    corrupt.pop();
    assert_ne!(super::load_index_bin(corrupt.as_ptr(), corrupt.len()), 0);

    let good = spec_index(&[(0, &["zinc"])]);
    assert_eq!(super::load_index_bin(good.as_ptr(), good.len()), 0);
    assert_ne!(super::load_index_bin([1, 2, 3].as_ptr(), 3), 0);
    let still = query_loaded(&good, &json!({"groups": [["zinc"]]}));
    assert_eq!(still["doc_ids"], json!([0]));
    assert_eq!(still["doc_count"], 1);
}

#[test]
fn bm25_orders_shorter_and_repeated_hits_before_a_long_document() {
    // n=3, total tokens=8, avgdl=8/3, df=3. IDF is clamped to 1e-6 because
    // ln((3-3+0.5)/(3+0.5)) is negative. The saturation term is about 1.479
    // for the repeated token, 1.344 for the one-token document, and 0.736 for
    // the five-token document. Ascending negative-BM25 order is doc 1, 2, 0.
    let index = spec_index(&[
        (0, &["zinc", "filler", "filler", "filler", "filler"]),
        (0, &["zinc", "zinc"]),
        (1, &["zinc"]),
    ]);
    let response = query_loaded(&index, &json!({"groups": [["zinc"]], "limit": 10}));
    assert_eq!(response["doc_ids"], json!([1, 2, 0]));
    assert_eq!(response["total_hits"], 3);
    assert_eq!(response["doc_count"], 3);

    let limited = query_loaded(&index, &json!({"groups": [["ZINC"]], "limit": 1}));
    assert_eq!(limited["doc_ids"], json!([1]));
    assert_eq!(limited["total_hits"], 3);

    let family = query_loaded(&index, &json!({"groups": [["zinc"]], "family": 1}));
    assert_eq!(family["doc_ids"], json!([2]));
    assert_eq!(family["total_hits"], 1);
}

#[test]
fn equal_scores_break_ties_by_family_ordinal_then_document_id() {
    let index = spec_index(&[(1, &["sameword"]), (1, &["sameword"]), (2, &["sameword"])]);
    let response = query_loaded(&index, &json!({"groups": [["sameword"]]}));
    assert_eq!(response["doc_ids"], json!([0, 2, 1]));
    assert_eq!(response["total_hits"], 3);

    let limited = query_loaded(&index, &json!({"groups": [["sameword"]], "limit": 2}));
    assert_eq!(limited["doc_ids"], json!([0, 2]));
    assert_eq!(limited["total_hits"], 3);

    let none = query_loaded(&index, &json!({"groups": [["sameword"]], "limit": 0}));
    assert_eq!(none["doc_ids"], json!([]));
    assert_eq!(none["total_hits"], 3);
}

#[test]
fn phrases_are_adjacent_and_groups_are_conjunctive() {
    let index = spec_index(&[
        (0, &["alpha", "beta", "gamma"]),
        (0, &["beta", "alpha", "gamma"]),
        (0, &["alpha", "extra", "beta"]),
    ]);
    assert_eq!(query_loaded(&index, &json!({"groups": [["alpha beta"]]}))["doc_ids"], json!([0]));
    assert_eq!(query_loaded(&index, &json!({"groups": [["beta alpha"]]}))["doc_ids"], json!([1]));
    assert_eq!(
        query_loaded(&index, &json!({"groups": [["alpha"], ["beta"]]}))["doc_ids"],
        json!([0, 1, 2])
    );
    assert_eq!(
        query_loaded(&index, &json!({"groups": [["extra", "missing"]]}))["doc_ids"],
        json!([2])
    );
}

#[test]
fn diacritics_fold_on_query_and_in_the_token_stream() {
    assert_eq!(super::tokenize("Café"), vec!["cafe".to_string()]);
    assert_eq!(super::tokenize("Cafe\u{0301}"), vec!["cafe".to_string()]);
    assert_eq!(super::tokenize("NAÏVE"), vec!["naive".to_string()]);
    assert_eq!(super::tokenize("æther"), vec!["æther".to_string()]);
    assert_eq!(super::tokenize(""), Vec::<String>::new());
    assert_eq!(super::tokenize("   "), Vec::<String>::new());

    let index = spec_index(&[(0, &["cafe"]), (1, &["naive"]), (2, &["æther"])]);
    assert_eq!(query_loaded(&index, &json!({"groups": [["CAFÉ"]]}))["doc_ids"], json!([0]));
    assert_eq!(query_loaded(&index, &json!({"groups": [["naive"]]}))["doc_ids"], json!([1]));
    assert_eq!(query_loaded(&index, &json!({"groups": [["aether"]]}))["total_hits"], 0);
    assert_eq!(query_loaded(&index, &json!({"groups": [["æther"]]}))["doc_ids"], json!([2]));
}

#[test]
fn fixture_text_folds_and_keeps_whole_tokens() {
    let legal = read_fixture("test/fixtures/legal_code/search.fixture.json");
    let title = legal["documents"][0]["title"].as_str().expect("fixture title");
    let tokens = super::tokenize(title);
    assert!(tokens.iter().any(|token| token == "waste"));
    assert!(tokens.iter().any(|token| token == "receptacles"));
    assert!(!tokens.iter().any(|token| token == "recept"), "a prefix is not a token");

    let names = read_fixture("test/fixtures/name-recall/operator-sample.json");
    let display = names["operator"]["display_name"].as_str().expect("display name");
    let display_tokens = super::tokenize(display);
    assert!(display_tokens.iter().any(|token| token == "ninos"));
    for key in ["accented", "decomposed", "unaccented"] {
        let query = names["queries"][key].as_str().expect("fixture query");
        assert_eq!(super::tokenize(query), vec!["nuestros".to_string(), "ninos".to_string()], "{key}");
    }
}
