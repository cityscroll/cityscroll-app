# Translating a string when it is written

A reader-facing string is finished when it reads correctly in every shipping
language, not when the English is merged. Two checks hold a change to that before
it is pushed, so the person or agent who wrote the English also writes the
translations, with the context still in hand.

## What is checked

`node tools/check_new_strings_translated.mjs` compares the dictionaries
(`site/i18n.js` and `site/i18n/lang/*.js`) with the commit the branch left `main`
at. It reports three things, and only for strings the change added or rewrote:

| Finding | What happened |
| --- | --- |
| copied | A language entry is a word-for-word copy of the English |
| unchanged | The English was rewritten and a language entry was left as it was |
| label | A new guide sentence keeps a bold label in English |

`node tools/build_guide_documents.mjs --check` then confirms that every guide page
and the language coverage matrix were rebuilt from the edited sources.

Entries that already copied the English on `main` are counted in the output and
never block. Translating them is separate work.

## When the English is right as it stands

Some English belongs in every language: an official name, a record title, or a
label the screen itself shows in English. A corrected typo does not change a
translation either. Say so in a commit message of the change, one item per line:

    Keeps-English: Racial Equity Report
    Translation-unchanged: outcome_prompt_privacy

`Keeps-English` takes a dictionary key or a bold label exactly as written. A label
a language already shows in English on `main` needs no line.

## Where it runs

Both checks are in [`.github/convoy-quick-gates.json`](../.github/convoy-quick-gates.json),
the list of quick checks run in the working copy before a push. They run when a
change touches the dictionaries or the guide sources. They are not CI jobs: a
failure there would arrive after the author has moved on, which is the delay
these checks exist to remove. Run the same two commands by hand before pushing
from a checkout that does not run that list.

Translations written this way stay machine-drafted until an editor records a
review; see [Language parity](public-guide.md#language-parity).
