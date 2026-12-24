# City wording index

This index answers an everyday question: when certified firms describe their work with a word or a two-word phrase, which City commodity categories do those firms register under?

It is built from the certified business directory and the City commodity directory. For each word and two-word phrase that at least two specialist firms use, it keeps a category when at least three of those firms hold it and the category is at least twice as common among them as among all specialist firms. A specialist firm is one that registers eight or fewer third-level categories. Firms that register more than eight are generalists. A word that only generalists use is left out. Firm counts on a published word still include every firm that uses it.

The top six categories are kept, ordered by how many firms hold them. Words used by two, three, or four firms are marked `low_support`. Miscellaneous, surplus, and "other" categories are left out, and so are pairs made only of ordinary connecting words.

Descriptions that spell out "artificial intelligence" are counted under "ai". "translation" also covers the related spellings firms actually write, such as "translator" and "translating". "chocolate" covers "chocolates".

Each category includes PASSPort requests released in the 24 months up to the newest request date in the public request file, how many requests are open now, and up to three agencies. Open counts and agency names are reused from the vendor product space demand table when that table already has them.

One word is one shard. Each shard file is at most 20 KB. The shard name is the start of the SHA-256 of the word, using the `shard_hex_chars` value on `site/data/city_wording/index.json`.

The index records `schema`, `generated_at`, `source_dates`, and a `data_sources` entry. The same inputs rewrite the same bytes.

People browse this from Find NYC bids. Saved, My company, and Email alerts are separate parts of the site.
