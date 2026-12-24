//! Host-target tests for `cityscroll.keyword_match.v1`.
//!
//! Match decisions, marked terms, and character offsets are the values
//! produced by `site/keyword_matcher.mjs` for the same strings: NFKC cleanup,
//! whole tokens, simple plurals, the reviewed `school` → `education` expansion,
//! and the `ida` / `nycida` agency alias. Fixture strings are read from
//! `test/fixtures/name-recall/operator-sample.json`.

use serde_json::{json, Value};
use std::path::PathBuf;

use crate::{
    corpus_free, corpus_load, corpus_search, search_batch, set_cldr_en_split, text_matches,
    wasm_result_len, wasm_result_ptr,
};

struct Doc {
    title: &'static str,
    summary: &'static str,
    search_text: &'static str,
    source: &'static str,
}

fn doc(title: &'static str, summary: &'static str, search_text: &'static str, source: &'static str) -> Doc {
    Doc { title, summary, search_text, source }
}

fn encode_corpus(docs: &[Doc]) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(&(docs.len() as u32).to_le_bytes());
    for doc in docs {
        for field in [doc.title, doc.summary, doc.search_text, doc.source] {
            let bytes = field.as_bytes();
            buf.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            buf.extend_from_slice(bytes);
        }
    }
    buf
}

fn last_json() -> Value {
    let len = wasm_result_len() as usize;
    let ptr = wasm_result_ptr();
    if len == 0 || ptr.is_null() {
        return json!([]);
    }
    let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
    serde_json::from_slice(slice).unwrap_or_else(|_| {
        panic!("search did not return json: {}", String::from_utf8_lossy(slice))
    })
}

fn search(query: &str, docs: &[Doc], limit: u32) -> Value {
    let buf = encode_corpus(docs);
    let q = query.as_bytes();
    search_batch(buf.as_ptr(), buf.len(), q.as_ptr(), q.len(), limit);
    last_json()
}

fn matches(text: &str, query: &str) -> bool {
    let t = text.as_bytes();
    let q = query.as_bytes();
    text_matches(t.as_ptr(), t.len(), q.as_ptr(), q.len()) == 1
}

fn marked(hit: &Value) -> String {
    let snippet = &hit["evidence"]["snippet"];
    let text = snippet["text"].as_str().expect("snippet text");
    let start = snippet["mark_start"].as_u64().expect("mark_start") as usize;
    let end = snippet["mark_end"].as_u64().expect("mark_end") as usize;
    // Snippet offsets are UTF-16 code units, matching the JavaScript string indexes.
    let mut out = String::new();
    let mut pos = 0usize;
    for ch in text.chars() {
        let next = pos + ch.len_utf16();
        if next > start && pos < end {
            out.push(ch);
        }
        pos = next;
        if pos >= end {
            break;
        }
    }
    out
}

struct CldrOff;
impl Drop for CldrOff {
    fn drop(&mut self) {
        set_cldr_en_split(0);
    }
}

fn cldr_on() -> CldrOff {
    set_cldr_en_split(1);
    CldrOff
}

fn repo_fixture(relative: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .join(relative);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|err| panic!("read {}: {err}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|err| panic!("parse {}: {err}", path.display()))
}

#[test]
fn ordinary_plural_phrase_synonym_and_alias_match_the_javascript_reference() {
    let mosquito = [doc(
        "Pesticides and Mosquito Control Products",
        "Products used by the Health Department.",
        "Pesticides and Mosquito Control Products Health Department",
        "notice:20260710020",
    )];
    let hits = search("mosquitos", &mosquito, 8);
    assert_eq!(hits[0]["doc_index"], 0);
    assert_eq!(hits[0]["evidence"]["field"], "title");
    assert_eq!(hits[0]["evidence"]["token_offsets"], json!([2, 3]));
    assert_eq!(hits[0]["evidence"]["character_offsets"], json!([15, 23]));
    assert_eq!(hits[0]["evidence"]["matched_normalized_term"], "mosquito");
    assert_eq!(hits[0]["evidence"]["source_identifier"], "notice:20260710020");
    assert_eq!(marked(&hits[0]), "Mosquito");

    let rat = [doc("Community Rat Management", "Rodent control training", "Community Rat Management training", "")];
    let whole = search("rat", &rat, 8);
    assert_eq!(whole[0]["evidence"]["field"], "title");
    assert_eq!(whole[0]["evidence"]["token_offsets"], json!([1, 2]));
    assert_eq!(whole[0]["evidence"]["character_offsets"], json!([10, 13]));
    assert_eq!(marked(&whole[0]), "Rat");
    assert!(hits[0]["evidence"]["source_identifier"].is_string());
    assert!(whole[0]["evidence"]["source_identifier"].is_null());

    let plural = [doc("City rats inspection", "", "City rats inspection", "")];
    assert_eq!(marked(&search("rat", &plural, 8)[0]), "rats");
    assert_eq!(marked(&search("rats", &rat, 8)[0]), "Rat");

    for title in [
        "Integrated Visiting Program",
        "Indirect Rate Implementation Services",
        "Waterfront strategy and ratio study",
        "Accreditation renewal",
    ] {
        assert!(!matches(title, "rat"), "{title} is not a whole-token rat hit");
    }

    assert!(matches("Aerial Mosquito Control", "mosquito control"));
    assert!(!matches("Mosquito products and rodent control", "mosquito control"));
    assert!(matches("Industrial Development Agency hearing", "industrial development agency"));
    assert!(!matches("Industrial projects from the development agency", "industrial development agency"));

    let education = [doc("Education Department professional development", "", "Education Department professional development", "")];
    let school_hit = search("school", &education, 8);
    assert_eq!(school_hit[0]["evidence"]["matched_normalized_term"], "education");
    assert_eq!(school_hit[0]["evidence"]["character_offsets"], json!([0, 9]));
    assert_eq!(marked(&school_hit[0]), "Education");

    let school = [doc("School construction bid", "", "School construction bid", "")];
    assert_eq!(marked(&search("school", &school, 8)[0]), "School");
    assert_eq!(search("education", &school, 8), json!([]));
    assert!(!matches("Educational materials catalog", "school"));
    assert!(!matches("School construction bid", "academy"));
    assert!(!matches("Pesticides and Mosquito Control Products", "mosqito"));

    assert!(matches("Industrial Development Agency hearing", "ida"));
    assert!(matches("Industrial Development Agency hearing", "NYCIDA"));
    assert!(!matches("IDA public hearing", "ida"));
    assert!(!matches("IDA public hearing", "tidal"));
}

#[test]
fn empty_query_corpus_and_fields_match_nothing() {
    let docs = [doc("City rats", "summary", "search", "notice:1")];
    assert_eq!(search("", &docs, 8), json!([]));
    assert_eq!(search("   ", &docs, 8), json!([]));
    assert_eq!(search("rats", &[], 8), json!([]));
    assert_eq!(search("rats", &[doc("", "", "", "")], 8), json!([]));
    assert!(!matches("", "rats"));
    assert!(!matches("City rats", ""));
    assert_eq!(search("rats", &docs, 0), json!([]));

    let buf = encode_corpus(&[]);
    let id = corpus_load(buf.as_ptr(), buf.len());
    assert_ne!(id, 0, "an empty corpus is a real handle");
    let q = b"rats";
    corpus_search(id, q.as_ptr(), q.len(), 8);
    assert_eq!(last_json(), json!([]));
    corpus_free(id);
}

#[test]
fn malformed_buffers_return_no_hit_and_do_not_panic() {
    assert_eq!(text_matches(std::ptr::null(), 0, std::ptr::null(), 0), 0);
    assert_eq!(corpus_load(std::ptr::null(), 0), 0);
    let short = [0u8, 1, 2];
    assert_eq!(corpus_load(short.as_ptr(), short.len()), 0);

    let q = b"rats";
    search_batch(std::ptr::null(), 0, q.as_ptr(), q.len(), 8);
    assert_eq!(last_json(), json!([]));

    let bad_query = [0xff, 0xfe];
    let text = b"City rats";
    assert_eq!(text_matches(text.as_ptr(), text.len(), bad_query.as_ptr(), bad_query.len()), 0);
    let buf = encode_corpus(&[doc("City rats", "", "City rats", "")]);
    search_batch(buf.as_ptr(), buf.len(), bad_query.as_ptr(), bad_query.len(), 8);
    assert_eq!(last_json(), json!([]));

    let mut truncated = Vec::new();
    truncated.extend_from_slice(&1u32.to_le_bytes());
    assert_eq!(corpus_load(truncated.as_ptr(), truncated.len()), 0);
    search_batch(truncated.as_ptr(), truncated.len(), q.as_ptr(), q.len(), 8);
    assert_eq!(last_json(), json!([]));

    let mut invalid = Vec::new();
    invalid.extend_from_slice(&1u32.to_le_bytes());
    invalid.extend_from_slice(&1u32.to_le_bytes());
    invalid.push(0xff);
    for _ in 0..3 {
        invalid.extend_from_slice(&0u32.to_le_bytes());
    }
    assert_eq!(corpus_load(invalid.as_ptr(), invalid.len()), 0);

    corpus_search(u32::MAX, q.as_ptr(), q.len(), 4);
    assert_eq!(last_json(), json!([]));
}

#[test]
fn nfkc_normalizes_compatibility_characters_and_keeps_diacritics() {
    let hits = search("file", &[doc("ﬁle cabinet", "", "ﬁle cabinet", "")], 4);
    assert_eq!(hits[0]["evidence"]["matched_normalized_term"], "file");
    assert_eq!(hits[0]["evidence"]["character_offsets"], json!([0, 4]));
    assert_eq!(marked(&hits[0]), "file");

    let parks = search("parks", &[doc("Ｐａｒｋｓ department", "", "Ｐａｒｋｓ department", "")], 4);
    assert_eq!(parks[0]["evidence"]["matched_normalized_term"], "park");
    assert_eq!(parks[0]["evidence"]["character_offsets"], json!([0, 5]));
    assert_eq!(marked(&parks[0]), "Parks");

    assert!(matches("Café terrace", "café"));
    assert_eq!(marked(&search("café", &[doc("Café terrace", "", "Café terrace", "")], 4)[0]), "Café");
    assert!(!matches("Café terrace", "cafe"), "NFKC does not strip accents");
    assert!(matches("rat\u{0000}inspection", "rat inspection"));

    let names = repo_fixture("test/fixtures/name-recall/operator-sample.json");
    let display = names["operator"]["display_name"].as_str().expect("display name");
    let accented = names["queries"]["accented"].as_str().expect("accented");
    let decomposed = names["queries"]["decomposed"].as_str().expect("decomposed");
    let unaccented = names["queries"]["unaccented"].as_str().expect("unaccented");
    assert!(matches(display, accented));
    assert!(matches(display, decomposed), "NFKC composes the decomposed fixture query");
    assert!(!matches(display, unaccented), "the unaccented fixture query stays distinct");
}

#[test]
fn documents_stay_in_input_order_and_title_beats_later_fields() {
    let docs = [
        doc("Catch basin maintenance", "", "Catch basin maintenance", ""),
        doc("Education Department professional development", "", "Education services award", ""),
        doc("School construction bid", "", "School construction bid", ""),
    ];
    let hits = search("school", &docs, 8);
    let hits_arr = hits.as_array().expect("hit list");
    assert_eq!(hits_arr.len(), 2);
    assert_eq!(hits_arr[0]["doc_index"], 1);
    assert_eq!(hits_arr[1]["doc_index"], 2);
    assert_eq!(hits_arr[0]["evidence"]["matched_normalized_term"], "education");
    assert_eq!(hits_arr[1]["evidence"]["matched_normalized_term"], "school");

    let first = search("school", &docs, 1);
    let first_arr = first.as_array().expect("limited hit list");
    assert_eq!(first_arr.len(), 1);
    assert_eq!(first_arr[0]["doc_index"], 1);

    let summary = [doc("unrelated title", "summary has rats", "search also rats", "")];
    let summary_hit = search("rat", &summary, 8);
    assert_eq!(summary_hit[0]["evidence"]["field"], "summary");
    assert_eq!(summary_hit[0]["evidence"]["token_offsets"], json!([2, 3]));
    assert_eq!(summary_hit[0]["evidence"]["character_offsets"], json!([12, 16]));
    assert_eq!(marked(&summary_hit[0]), "rats");

    let title = [doc("City rats", "also rats", "rats again", "")];
    assert_eq!(search("rats", &title, 8)[0]["evidence"]["field"], "title");
}

#[test]
fn a_long_field_keeps_a_ninety_character_snippet_window() {
    let prefix = "x".repeat(100);
    let suffix = "y".repeat(100);
    let title = format!("{prefix} rats {suffix}");
    let buf = {
        let mut buf = Vec::new();
        buf.extend_from_slice(&1u32.to_le_bytes());
        for field in [title.as_str(), "", "", ""] {
            let bytes = field.as_bytes();
            buf.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            buf.extend_from_slice(bytes);
        }
        buf
    };
    let q = b"rat";
    search_batch(buf.as_ptr(), buf.len(), q.as_ptr(), q.len(), 4);
    let hits = last_json();
    assert_eq!(hits[0]["evidence"]["character_offsets"], json!([101, 105]));
    let snippet = hits[0]["evidence"]["snippet"]["text"].as_str().unwrap();
    assert!(snippet.starts_with('\u{2026}'));
    assert!(snippet.ends_with('\u{2026}'));
    assert_eq!(marked(&hits[0]), "rats");
    assert_eq!(hits[0]["evidence"]["snippet"]["mark_start"], 91);
    assert_eq!(hits[0]["evidence"]["snippet"]["mark_end"], 95);
}

#[test]
fn colon_and_dot_splitting_follows_the_host_segmenter_switch() {
    // Default segmentation agrees with Node's Intl.Segmenter("en-US"): colon
    // and a letter-internal dot stay inside the word, so "agency" is not a hit
    // in "agency:id:city" and "3.14" stays one token. The CLDR switch is the
    // documented workerd tailoring (split "a:b", split non-numeric dots).
    assert!(!matches("agency:id:city", "agency"));
    assert!(matches("agency:id:city", "agency:id:city"));
    assert!(!matches("example.com", "com"));
    assert!(matches("example.com", "example.com"));
    assert!(matches("value 3.14 listed", "3.14"));
    assert!(!matches("value 3.14 listed", "3"));
    assert!(!matches("U.S.A. grant", "u"));

    let _guard = cldr_on();
    assert!(matches("agency:id:city", "agency"));
    assert!(matches("agency:id:city", "city"));
    assert!(matches("example.com", "com"));
    assert!(matches("example.com", "example.com"));
    assert!(matches("value 3.14 listed", "3.14"));
    assert!(!matches("value 3.14 listed", "3"));
    assert!(matches("U.S.A. grant", "u"));
    assert!(matches("U.S.A. grant", "a"));
}

#[test]
fn corpus_search_returns_the_same_evidence_as_the_one_shot_batch() {
    let docs = [doc(
        "Pesticides and Mosquito Control Products",
        "Products used by the Health Department.",
        "Pesticides and Mosquito Control Products Health Department",
        "notice:20260710020",
    )];
    let buf = encode_corpus(&docs);
    let id = corpus_load(buf.as_ptr(), buf.len());
    assert_ne!(id, 0);
    let q = b"mosquitos";
    corpus_search(id, q.as_ptr(), q.len(), 8);
    let from_corpus = last_json();
    corpus_free(id);
    assert_eq!(from_corpus, search("mosquitos", &docs, 8));
    assert_eq!(marked(&from_corpus[0]), "Mosquito");
}
