# verTerm

cmux の操作感（縦のワークスペースタブ、ペイン分割、通知、ショートカット）に、VS Code のようなファイルの表示と編集を足したデスクトップアプリのプロトタイプです。

- ターミナル: [ghostty-web](https://github.com/coder/ghostty-web)（Ghostty の VT コアを WebAssembly にしたもの）
- エディター: CodeMirror 6
- プレビュー: Markdown（markdown-it、highlight.js、KaTeX、Mermaid）、PDF（pdf.js）、画像、差分
- 土台: TypeScript と Electrobun 2（Bun のメインプロセスと OS 標準の WebView）

![verTerm の画面。左にグループ（エージェントの状態、ブランチ、ポート）と AI の使用量、中央にエージェントと開発サーバーのターミナル、右端にファイルツリー](docs/screenshot.png)

## 起動

Node.js 22 以上が必要です（`.nvmrc` と同じ版）。Bun と Electrobun 本体は初回のコマンド実行時に自動で取得されます。

```bash
npm install
npm run dev
```

開くフォルダーは、環境変数 `VERTERM_WORKSPACE`、設定の `workspace`、ホームの順で決まります。前回開いていたフォルダーは、保存したセッションの復元で戻ります（設定の「前回の状態の復元」）。

```bash
VERTERM_WORKSPACE=~/dev/myproject npm run dev
```

配布用のビルドは `npm run build` です。

メインプロセスのログは `~/.verterm/logs/verterm.log` に残ります（落ちたときのエラーも記録します）。1 MB を超えると `verterm.log.1` に移し、新しく書き始めます。日本語の変換が、キーもクリックもないまま終わったとき（確定されずに消えたとき、勝手に確定されたとき）は、`[ime]` で始まる行を残します。行には、変換していた文字数、置いていた時間、ウィンドウとキーボードの状態、直前のウィンドウの出来事が入ります。変換中の文字そのものは記録しません。

## リリース

版の番号は `package.json` の `version` だけに書きます（`electrobun.config.ts` はそこから読みます）。git の操作（コミット、タグ、push）は人間が行います。

1. `package.json` の `version` を上げ、`npm install --package-lock-only` でロックファイルの版もそろえる。
2. その変更を main に入れ、CI が通ったら、そのコミットに `vX.Y.Z` のタグを打つ。
3. タグのコミットで `npm run build` を実行し、`artifacts/` にできたものを配る。
4. 前の版の成果物は消さずに残す。新しい版に不具合が見つかったら、前の版を配り直す。どのコミットから作ったかは、タグとログの1行目の版で分かる。

## できること

- **ワークスペースとペイン**：上のバーにタブで並ぶワークスペース、その中のグループ、上下左右の分割、タブ。タブはドラッグで並べ替え、別のペインへの移動、端に落としての分割ができます
- **ターミナル**：ghostty-web。日本語入力、パスと URL の ⌘クリック、`cd` へのツリーの追従
- **ワークスペースのタブとグループ一覧**：上のバーのタブにワークスペースを並べ、入力待ちの数を出します。左の一覧には、ワークスペースの中のグループ（分割とタブを持つ1画面）ごとに、実行中のコマンド、エージェントの状態（実行中・入力待ち・完了）、通知、ブランチ、ポートを出します
- **AI の使用量**：Claude、OpenAI Codex、GitHub Copilot、Antigravity の使用率とリセットまでの時間
- **ファイル**：ツリー、名前で開く（⌘P）、全文検索、作成・移動・削除、編集と保存
- **プレビュー**：Markdown（数式、Mermaid、HTML）、PDF、画像、差分。エージェントが書き換えると自動で更新します
- **git**：変更の一覧と差分、コミット履歴グラフ（Graph）、ペインの見出しにブランチと変更量
- **内蔵ブラウザー**：リンクと開発サーバーを、作業の隣で開きます
- **復元**：終了時の状態と、フォルダーごとの分割とタブ。ターミナルの文字も戻せます（既定はオフ）
- **設定**：テーマ（11種）、フォント、ショートカットなどを画面から変更できます（⌘,）

## ドキュメント

| 文書 | 内容 |
| --- | --- |
| [できること](docs/features.md) | 機能ごとの詳しい説明 |
| [エージェントに任せて、見て回る機能](docs/features-tasks.md) | ステータスバー、ジャンプ、作業ツリーのタスク、差分のメモ、会話の表示 |
| [ショートカット](docs/shortcuts.md) | macOS と Windows のキーの一覧 |
| [設定](docs/settings.md) | 設定画面の項目と `~/.verterm/config.json` |
| [動作確認](docs/testing.md) | 自動テストの項目、CI、手動の確認 |
| [ペットへの受け渡し](docs/pets.md) | エージェントの状態を claude-pets のペットに出す仕組み |
| [環境ごとの違いと既知の制限](docs/platforms.md) | macOS と Windows の違い、できないこと |
| [作りとファイル構成](docs/architecture.md) | 仕組みの概要と、ソースの場所 |
