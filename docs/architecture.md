# 作りとファイル構成

## 作りについて

- ターミナルは、変化があったときだけ描きます。ghostty-web は本来、すべてのターミナルを毎秒60回描き直すので、差し替えています（`src/mainview/terminal-render.ts`）。内部に触れるため、`ghostty-web` は版を固定しています。
- PDF は、表示範囲に近いページだけを、同時に2ページまで描きます。速くスクロールして通り過ぎたページは描きません。

- 画面は、メインプロセスが `127.0.0.1` の空きポートで立てるサーバーから配信します。ファイルの中身と PTY の入出力も、同じサーバーの HTTP と WebSocket で運びます。
- サーバーは起動ごとの乱数トークンを要求し、Host ヘッダーと Origin ヘッダーも確かめます。トークンは読み込み直後にページの URL から消し、ページには Referrer を送らない指定と、スクリプトをアプリ自身のものに限る CSP を付けています。
- `verterm` コマンドの受け口（`/control`）は、画面用のトークンとは別の鍵を使います。鍵はターミナルのシェルに環境変数で渡すだけで、要求は画面が問い合わせて受け取り、実行して答えます（`src/bun/control.ts`、`src/mainview/control.ts`。[features-agents.md](features-agents.md#スクリプトからの操作verterm-コマンド)）。
- Markdown の中の HTML は、許可したタグと属性だけを残します（`id`、`name`、`style`、イベントハンドラー、`javascript:` などのリンクは残しません）。プレビューはアプリの API と同じオリジンで動くためです。
- 読み書きできるのは、起動時のフォルダー、フォルダー選択ダイアログで選んだフォルダー、前回のセッションから復元したワークスペースのフォルダー、ターミナルで `cd` した先（git リポジトリの中なら、そのリポジトリの最上位）の中だけです。
- ターミナルの描画は、cmux が使うネイティブの libghostty ではありません。ネイティブ版は WebView の中に置けないためです。エスケープシーケンスの解釈は Ghostty と同じコードで、描画は Canvas です。
- 内蔵ブラウザーは、ページの上に重ねて描かれる別の WebView です。メニューやクイックオープンを開いている間は、隠れないように一時的に非表示にします。

## ファイル構成

```text
verterm.config.ts        既定の設定（色、フォント、シェル、ショートカット）
electrobun.config.ts     ビルド設定（同梱するファイルの一覧）。版は package.json から読む
hutch.config.ts          ツールチェーン（Hutch・Electrobun）の版の固定
src/shared/config.ts     設定と、メインプロセス・画面の間でやり取りする型
src/shared/color.ts      #rrggbb の色の読み取り
src/shared/themes.ts     テーマの定義
src/shared/tilde.ts      ホームフォルダーを ~ に短くしたパス
src/shared/lsof-name.ts  lsof が書くファイル名を元の名前に戻す
src/shared/tex.ts        TeX の .log の読み取り、%!TEX root の注記、コマンドの引数への分け方
src/shared/control.ts    verterm コマンドの要求と答えの型、要求の確かめ方
src/shared/conversation.ts Claude Code の会話の記録の行の読み取り
src/shared/shell-quote.ts シェルに渡す文字列の引用
src/shared/watchdog.ts   画面の生存の知らせ（heartbeat）の型と読み方
src/bun/                 メインプロセス（Bun）
  index.ts               起動。サーバーを立ててウィンドウを開く
  settings.ts            設定とセッションの読み書き
  scrollback.ts          ターミナルの文字の保存（~/.verterm/scrollback、本人だけが読める権限）と削除
  log.ts                 ログのファイル（~/.verterm/logs/verterm.log）と、落ちたときの記録
  watchdog.ts            画面が応答しなくなったのを見つけ、知らせて直前のキーを記録する
  verterm-home.ts        ~/.verterm の場所、そこに置くスクリプトの書き込み、使わなくなったファイルの片付け
  server.ts              HTTP のルーティング
  respond.ts             JSON の応答の組み立て
  smoke-routes.ts        スモークテストのときだけ答えるルート（/api/smoke…）
  roots.ts               読めるフォルダーの管理、パスがフォルダーの中かの判定、ツリーの一覧
  files.ts               ファイルの一覧、全文検索、書き込み、作成・移動・削除
  git.ts                 git の状態、差分、プルリクエスト（リポジトリの設定に書かれたコマンドは動かさない）
  git-repo.ts            リポジトリの場所とブランチ名（.git を直接読む）
  run.ts                 外部コマンド（git、gh、ps、lsof）の実行と時間切れ
  usage/                 AI の使用量（Claude、Codex、Copilot ごとに、ログと gh から集める）
  claude-code.ts         Claude Code の設定（~/.claude/settings.json）の読み書き
  codex-config.ts        Codex CLI の設定（$CODEX_HOME/config.toml）の1つのキーだけを書き換える処理
  agent-hooks.ts         エージェントの状態を知らせるフックの用意と登録
  worktree-copy.ts       新しい作業ツリーへ .worktreeinclude のファイルをコピーするスクリプト
  agent-conversation.ts  会話の表示のために、Claude Code の会話の記録を、増えた分だけ読む
  keep-awake.ts          スリープの抑止（caffeinate など）
  resources.ts           ターミナルから動いているプロセスの CPU とメモリーの集計
  pasted-images.ts       会話の入力欄に貼り付けた画像を、一時フォルダーに保存する
  agent-transcript.ts    エージェントの会話の記録から、許可を待っている操作や最後の応答を読む
  tex.ts                 .tex のビルド（%!TEX root の解決、設定のコマンドをシェルなしで実行、1文書1本ずつ）と .log の読み取り
  path-env.ts            Finder から起動したときに足りない PATH を補う。シェルの設定ファイルにある環境変数を尋ねる
  terminals.ts           ターミナル用 WebSocket と、各ターミナルの状態の配信
  control.ts             verterm コマンド（~/.verterm/bin に書き出す）と、その受け口
  osc.ts                 通知とフォルダー変更のエスケープシーケンスの検出
  locale.ts              シェルの文字コード（UTF-8）と、出力を文字の境界で区切る処理
  process-info.ts        実行中のコマンド、フォルダー、ポートの取得
  pty.ts                 PTY の実装（OS ごとの切り替え）
  menu.ts                アプリケーションメニュー
  quit-guard.ts          未保存の変更があるときの、終了とウィンドウを閉じる前の確認
  dock-icon.ts           Dock のアイコンをアプリのものにする（macOS）
  folder-layout.ts       フォルダーごとのレイアウトとコマンド（.verterm/layout.json）の読み書きと承認
  pets.ts                エージェントの状態を claude-pets に渡すファイルの書き出し（pets.md）
src/mainview/            画面（WebView）
  index.ts               起動。各部品をつなぐ
  index.html / index.css 画面の骨組みと見た目
  api.ts                 サーバーの API の呼び出し（トークンの受け取り）
  workspaces.ts          ワークスペースとグループ（1画面ぶんのペインとタブ）の追加・切り替え・並べ替え、タブを開く処理
  layout.ts              ペインの分割ツリーとタブ
  drag.ts                ポインターでのドラッグ（境界の幅の変更と、タブやワークスペースのタブの移動。落とす先の表示）
  sidebar.ts             上のワークスペースのタブと、左のグループ一覧と、右のパネルの切り替え
  columns.ts             ウィンドウが狭いときに、左右の列を自動で隠す・ペインの上に重ねる
  explorer.ts            ファイルツリーとファイル操作
  file-import.ts         アプリの外から落としたファイルの取り込み
  folder-layout.ts       フォルダーのコマンドを動かす前の確認と、今の分割のレイアウトへの書き出し
  search-panel.ts        全文検索のパネル
  git-panel.ts           変更一覧のパネル
  git-graph.ts           コミット履歴のグラフの列の割り当て
  settings/              設定の画面（ページの定義、入力部品、ウィンドウ）
  conversation.ts        ターミナルの上に重ねる、Claude Code の会話の表示と入力欄
  statusbar.ts           ウィンドウの下端のステータスバー
  jump.ts                すべてのタブとグループから探して移る画面
  new-task.ts            作業ツリーを作ってエージェントを始めるダイアログ
  clean-worktrees.ts     作業ツリーを片付けるダイアログ
  new-parent.ts          親エージェントを始める
  tasks.ts               親が始めた子のエージェントの状態と、伝言
  palette.ts             クイックオープン
  notifications.ts       通知の記録と一覧
  control.ts             verterm コマンドの要求を実行して答える
  watchdog.ts            本体に生存を知らせ、直前のキーの種類を添える
  usage.ts               使用量のパネル
  findbar.ts             検索欄（プレビュー用のファイル内検索と、ターミナル内の検索で共有）
  overlay.ts             トースト、右クリックメニュー
  terminal.ts            ターミナルのタブ
  terminal-input.ts      ターミナルのキー入力と日本語入力
  keys.ts                ghostty-web が送らない・違って送るキーの、端末のシーケンスへの変換
  terminal-glyphs.ts     全角の文字を2セルの中央に描く（変換中の文字と共通）
  terminal-render.ts     ターミナルを変化があったときだけ描く
  agent-screen.ts        Claude Code の画面から、入力欄か確認が出ているかを読む
  scroll-keeper.ts       ページの中で動かした表示の、スクロールの位置を戻す
  settle.ts              大きさが変わり続ける間の処理を間引き、落ち着いた最後の値で動かす
  terminal-mouse.ts      ホイールと左ボタンのドラッグを、マウス報告としてプログラムに送る
  terminal-links.ts      ターミナルに出たパスのリンク
  terminal-search.ts     ターミナルの画面とスクロールバックの検索
  terminal-scrollback.ts ターミナルの文字の読み出しと、前回の文字の書き戻し
  viewers/               エディター、Markdown、PDF、画像、差分、ブラウザーのタブと、.tex の自動ビルド（tex.ts）
  shortcuts.ts           ショートカットの解釈
  ime.ts                 日本語入力の変換中のキーかどうかの判定
  theme.ts               配色の適用
  zoom.ts                文字サイズの拡大と縮小
  paths.ts               パスの正規化
  dom.ts / icons.ts      DOM の組み立てとアイコン
  watcher.ts             開いているファイル、ブランチ、変更の監視
  smoke.ts               アプリ内の自動テスト
canvas/                  部品のキャンバス（npm run canvas。docs/testing.md）
  server.ts              ページの配信と、作り物のデータを返す /api
  groups.ts              並べる部品と、その種類・状態の一覧
  camera.ts              移動と拡大・縮小、表示の位置の保存
scripts/check-style.mjs  色・文字の大きさ・角の丸みがトークンを通っているかの検査
scripts/smoke.mjs        ビルドして起動し、自動テストの結果を集める
scripts/make-samples.mjs samples/sample.pdf の生成
scripts/bench-render.ts  ターミナルの描画が1フレームに画面を読み出す時間を、ghostty-web のままと差し替え後で比べる（bun で実行）
scripts/mac-info-plist.mjs macOS の Info.plist にマイクとほかのアプリの操作の使用目的を足す（ビルドの postBuild と postWrap）
scripts/build.mjs        配布用のビルド。macOS ではアプリ全体に署名する（`npm run build`）
scripts/mac-bin/codesign ビルド中の署名に、アプリを ID で見分ける指定を足す（更新しても macOS の許可が残る）
scripts/make-icon.swift  assets/icon-source.jpeg からアプリのアイコン（assets/icon.png、icon-256.png、icon.iconset）を作る（macOS）
assets/                  アプリのアイコンとその元の画像
samples/                 確認用のファイル
```

## 見た目の決まり

画面の見た目の値は、`src/mainview/index.css` の先頭（`:root`）に CSS の変数として決めてあります。新しく画面を足すときは、値をその場で決めずに、次の変数を使います。

| 種類 | 変数 | 値 |
| --- | --- | --- |
| 文字の大きさ | `--font-2xs`、`--font-xs`、`--font-sm`、`--font-md`、`--font-lg`、`--font-code`、`--font-doc`、`--font-clock` | 10、11、12、13、14px と、コード（12.5px）、Markdown の本文（14.5px）、新しいタブの時計（64px） |
| 角の丸み | `--radius-xs`〜`--radius-xl`、`--radius-pill` | 4、6、8、10、14px と、両端が丸い形 |
| 余白 | `--space-1`〜`--space-6` | 2、4、8、12、16、24px |
| ボタン・入力欄・切り替えの高さ | `--control-height` | 24px（どの画面でも同じ） |
| 意味ごとの色 | `--danger`、`--warning`、`--conflict`、`--success`、`--text-strong`、`--text-soft`（`--text` と `--text-muted` の中間。テーマに追従する）ほか | `#` で書く色は `:root` の定義だけに置く |
| 影 | `--shadow`、`--shadow-strong`、`--shadow-soft` | メニューやトースト、ダイアログ、検索ボックスの影 |

- テーマで変わる色（`--accent`、`--bg`、`--text` など）は、`src/mainview/theme.ts` が起動時と設定の変更時に上書きします。意味ごとの色は、テーマでは変わりません。
- 半透明の薄い重ねも `--hover`、`--selected`、`--hairline`、`--backdrop` などの変数を使います。直接書いた色は `scripts/check-style.mjs` がエラーにします。タブの列の端をぼかすマスクの `#000` は、色ではなく透明度の指定です。
- Markdown と差分の本文は、`--font-doc` と `--font-code` に、拡大・縮小の倍率（`--zoom`）を掛けた大きさです。
- 余白は、段階と同じ値だけを変数にしてあります（6px、10px などはそのまま）。
- 文字のボタンは `textButton()`、選択肢は `segments()`、状態の印は `badge()`、アイコンだけのボタンは `iconButton()` で作ります（`src/mainview/dom.ts`）。大きさの違う種類（タブやワークスペースの閉じるボタン、設定の既定に戻すボタン）は、`className` で足します。
