# Changelog

## [0.5.7](https://github.com/scttcper/dom/compare/@ctrl/dom@0.5.6...@ctrl/dom@0.5.7) (2026-12-16)


### Bug Fixes

* **dom:** Keep indices live and speed up form and text queries ([6a7eddd](https://github.com/scttcper/dom/commit/6a7edddf793c01a709066248d374dddff19b1011))


### Performance

* **dom:** Batch named shadow slot reassignment ([#67](https://github.com/scttcper/dom/issues/67)) ([654e1d1](https://github.com/scttcper/dom/commit/654e1d15132944ba09d5ee6120c6502e43ff54b7))
* **dom:** Keep the base URL cached across unrelated edits ([162d575](https://github.com/scttcper/dom/commit/162d5750e730198d6427d5136844d5a94c5de25f))
* **dom:** Speed up role queries for buttons with decorative icons ([fe7fd8f](https://github.com/scttcper/dom/commit/fe7fd8f5a5d9553068a1d9104265d1422ace00dc))
* **dom:** Speed up style checks and React key warnings ([#68](https://github.com/scttcper/dom/issues/68)) ([169f652](https://github.com/scttcper/dom/commit/169f652fd269dc6ea2f40b943f71f7e4790b35ea))
* **testing-library:** Index repeated exact queries ([a1e1adc](https://github.com/scttcper/dom/commit/a1e1adcd37e46f5cb428c2aaa86e79f41b460e66))

## [0.5.6](https://github.com/scttcper/dom/compare/@ctrl/dom@0.5.5...@ctrl/dom@0.5.6) (2026-12-16)


### Bug Fixes

* **dom:** Keep children indices live before length is read ([c6c6c74](https://github.com/scttcper/dom/commit/c6c6c7439fe0d4efc67f626008efdd3a7fe2029a))


### Performance

* **dom:** Avoid shifting large live children collections ([4471710](https://github.com/scttcper/dom/commit/4471710cde4db305518d053259cc302003527015))
* **dom:** Speed up NodeList creation for common queries ([209617e](https://github.com/scttcper/dom/commit/209617e92fc770b093cccb67641a32f64a365d81))

## [0.5.5](https://github.com/scttcper/dom/compare/@ctrl/dom@0.5.4...@ctrl/dom@0.5.5) (2026-12-16)


### Performance

* **dom:** Reuse parser and query buffers ([2fd5395](https://github.com/scttcper/dom/commit/2fd53957d71b000cdfa0acacbfb1f3f64be604e9))
* **dom:** Speed up Bun collections and benchmark Carbon Svelte ([#57](https://github.com/scttcper/dom/issues/57)) ([44f6695](https://github.com/scttcper/dom/commit/44f6695cfeda7e8c9fc69e0873d753f3cef5f64f))

## [0.5.4](https://github.com/scttcper/dom/compare/@ctrl/dom@0.5.3...@ctrl/dom@0.5.4) (2026-12-14)


### Bug Fixes

* **dom:** Align iframe, cookie and XML behavior with jsdom 31.3 ([#55](https://github.com/scttcper/dom/issues/55)) ([8e4c813](https://github.com/scttcper/dom/commit/8e4c813c6ba828ec5736955ab85f5a017f503175))

## [0.5.3](https://github.com/scttcper/dom/compare/@ctrl/dom@0.5.2...@ctrl/dom@0.5.3) (2026-12-13)


### Performance

* **dom:** Speed up window setup and stabilize shadow host lookups ([#53](https://github.com/scttcper/dom/issues/53)) ([aa29634](https://github.com/scttcper/dom/commit/aa29634029e76ef84ee4d5a1d17bb8685e0cafa7))

## [0.5.2](https://github.com/scttcper/dom/compare/@ctrl/dom@0.5.1...@ctrl/dom@0.5.2) (2026-12-12)


### Performance

* **dom:** Reduce allocations and repeated tree scans in React tests ([#50](https://github.com/scttcper/dom/issues/50)) ([148c937](https://github.com/scttcper/dom/commit/148c937a7340d9155640112a57484be018007819))
* **dom:** Shrink bundles and reduce allocations in React tests ([#52](https://github.com/scttcper/dom/issues/52)) ([6fc82aa](https://github.com/scttcper/dom/commit/6fc82aa5f253a14b0b7021fc16d9ca048e34ca61))

## [0.5.1](https://github.com/scttcper/dom/compare/@ctrl/dom@0.5.0...@ctrl/dom@0.5.1) (2026-12-11)


### Performance

* **vitest:** Unproxy React CJS packages and skip cjs-module-lexer ([#47](https://github.com/scttcper/dom/issues/47)) ([4bb0bc2](https://github.com/scttcper/dom/commit/4bb0bc21ecb99a21b84a64a595f685084a00f697))

## [0.5.0](https://github.com/scttcper/dom/compare/@ctrl/dom@0.4.12...@ctrl/dom@0.5.0) (2026-12-11)


### Features

* **dom:** Track jsdom 31.2 with one moving jsdom profile ([#45](https://github.com/scttcper/dom/issues/45)) ([cd285bb](https://github.com/scttcper/dom/commit/cd285bb534cb27a377ccf3e7d014905874bbafd0))

## [0.4.12](https://github.com/scttcper/dom/compare/@ctrl/dom@0.4.11...@ctrl/dom@0.4.12) (2026-12-09)


### Bug Fixes

* **dom:** Retain ownObjectCreateMaps objects against minifier DCE ([aa9a13f](https://github.com/scttcper/dom/commit/aa9a13fe997fe469a030e0afa6bdb006ae7f186d))
* **user-event:** Sync the port with upstream 14.6.14 ([d63526b](https://github.com/scttcper/dom/commit/d63526b6dec1307a469704b75f19d8b8021f0382))


### Performance

* **dom:** Trim per-file startup costs found in downstream profiles ([#44](https://github.com/scttcper/dom/issues/44)) ([6bc9a3e](https://github.com/scttcper/dom/commit/6bc9a3e7a3151b906cfc6ade9fb5ea31ec40457d))
