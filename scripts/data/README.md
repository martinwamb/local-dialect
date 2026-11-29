# Sentence-pair data for import-content.ts

`kikuyu-english.json` is derived from
[DigiGreen/KikuyuEnglish_translation](https://huggingface.co/datasets/DigiGreen/KikuyuEnglish_translation)
by DigiGreen, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The changes from the original:
- the English and Kikuyu columns of all 8 sheets of "English - Kikuyu Sentence Pairs Final (1).xlsx" were read;
- pairs were kept only if the Kikuyu side has 3–12 words, with an English/Kikuyu word-count ratio of 0.5–2.0;
- leading list numbering such as "(4)" was stripped;
- Kikuyu duplicates were removed.

The result is 1,887 pairs, converted on 2026-11-29.
