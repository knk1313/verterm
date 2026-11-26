# AGENTS.md

このファイルは、このリポジトリで動くAIコーディングエージェント（Claude Code、OpenAI Codexなど）が共通で参照する**禁止事項と最低限のチェック**を集めた索引である。

- **Claude Code**：ルートの`CLAUDE.md`が`@AGENTS.md`で取り込む
- **OpenAI Codex**：ルートの`AGENTS.md`を直接読み込む

本ファイルは、AIが**コードを書く・直す・出す**ときに踏み外してはいけない事項に絞る。

## プロジェクト概要

`README.md`と`docs/architecture.md`を参照（技術スタック・ディレクトリ構成）。機能の説明は`docs/`に分けてある。

## コマンド

すべてリポジトリのルートで実行する。

| 用途 | コマンド | 補足 |
|---|---|---|
| 依存のインストール | `npm install` | |
| SDKの展開 | `npm run prepare:devkit` | `.hutch/devkit`を作る。型の検査の前に一度必要 |
| 型の検査 | `npm run typecheck` | 未使用のコードもエラーになる |
| テスト | `npm run smoke` | ビルドして実アプリを起動し、WebViewの中で全機能を確かめる。ウィンドウが開く |
| 起動 | `npm run dev` | `VERTERM_WORKSPACE=<フォルダー>`で開く場所を指定できる |
| ビルド | `npm run build` | 配布用 |

lintとformatterは入れていない。`hutch`コマンドは直接使わず、`npx electrobun`（上の各コマンド）を使う。

## 完了の前に確かめる

「できた」と返答する前に、上の表の型の検査とテストを実行し、結果を返答に書く。画面を変えたときは、画面を開いて確かめる。実行できなかった検査は、実行できなかったと書く。

画面を開いて確かめるには、`npm run smoke` が macOS で保存する `smoke-shots/` のスクリーンショットを、画像として開いて見る。数値の検査が通っても、字間・色・重なりの崩れは画像でしか分からない。変えた画面が撮られていなければ、`src/mainview/smoke.ts` の `shot()` で撮る場所を足してから見る。

機能を足したら、`src/mainview/smoke.ts`にその機能の確認を足す。機能の説明は`docs/features.md`に、テストの項目は`docs/testing.md`に足す。Windowsで動かない部分は、コードのコメントと`docs/platforms.md`の「環境ごとの違い」に書く。

PRを出す前に、差分を新しい文脈でレビューする（Claude Codeなら`/code-review`。認証や入力の扱いに触れる変更は`/security-review`も）。同じ指摘が繰り返し出るなら、[REVIEW.md](REVIEW.md)かこのファイルに決まりとして書き足す。

## git操作

**gitを操作しない**。次の操作は、すべて人間が行う。人間が明示的に依頼したときだけ実行する。

- ブランチの作成・切り替え
- `add`、`commit`、`push`、`merge`、`rebase`、`reset`、`stash`
- PRの作成

コードの変更は、作業ツリーに残すところまでで止める。状態を確認する読み取り専用のコマンド（`git status`、`git log`、`git diff`など）は実行してよい。

## ドキュメントとコードの食い違い

**ドキュメントと既存のコードが食い違うときは、コードの書き方に従う**。READMEや注記の説明が古いまま残っていることがあるため、動いているコードを正とする。

見つけた食い違いは、その場で黙って直さず、作業の最後の返答ですべて挙げる。ドキュメントを直すかどうかは、人間が決める。

## 規約

- **コミットメッセージ**：日本語。1行目に`feat:`などの種別prefixを付ける（`feat`、`fix`、`refactor`、`perf`、`chore`、`docs`、`test`、`ci`）。
- **Issue**：タイトルに種別prefixを付ける。本文は`.github/ISSUE_TEMPLATE/`のテンプレート（`機能追加.md`か`バグ修正.md`）を選び、その見出し構成のまま全項目を埋める。調査タスクは`機能追加.md`を使う。
- **PR**：`.github/pull_request_template.md`の見出し構成のまま全項目を埋める。
- **コードのコメント**：既存のコードに合わせて英語で書く。画面に出る文言と、`README.md`・`docs/`のドキュメントは日本語で書く。
