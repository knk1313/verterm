# 動作確認

## 自動（macOS と Windows で同じ手順）

```bash
npm run smoke
```

アプリをビルドして起動し、本物の WebView で次の項目を確かめます。結果は標準出力と `smoke-result.json` に出て、1つでも失敗すると終了コードが1です。テストは `samples/` の中に `smoke-` で始まるファイルを作り、最後に消します。前の実行が途中で落ちて残したものは、次の実行の始めに消します（残っていると、編集やファイル操作の確認が続けて落ちるため。git で管理しているファイルは消しません）。`samples/` に自分のファイルを置くときは、名前を `smoke-` で始めないでください。テストの途中でウィンドウが見えなくなる（ほかのアプリの全画面、別のデスクトップ）と、ログに `the window is now hidden` と出し、その間に落ちた確認の理由に `(the window was hidden during this check, so drawing was throttled)` と添えます。ほかのウィンドウに覆われただけのときは見分けられません。

macOS では、主な画面のスクリーンショットを `smoke-shots/` に保存し、最後にそのパスを出します。数値の検査では見落とす見た目の崩れ（字間、色、重なり）を、人や AI エージェントが目で確かめるためのものです。ウィンドウの番号で撮るので、ほかのウィンドウは写らず、前面にも出しません（前面に出すと、ほかのアプリで打った文字がテストのターミナルに入っていました）。番号で撮れないときだけ、前面に出して画面の範囲で撮ります。テストの間、ウィンドウはキーボードを奪わずにほかのウィンドウより上に置きます（覆われたウィンドウは WebKit が描画やタイマーを間引き、PDF やプレビューの確認が時間切れになるため）。いまは、ターミナルの日本語（`terminal-japanese`）、カーソル位置の変換欄（`ime-composition`）、右端で折り返した変換欄（`ime-composition-right-edge`）、ターミナル内の検索（`terminal-find`）、ブラウザーの新しいタブ（`browser-start`）、設定のブラウザーのページ（`settings-browser`）、ワークスペースのタブのドラッグ（`workspace-drag`）、エージェントの会話の再開のボタン（`agent-resume-bar`）、許可を待つグループの行（`group-row-asking`）、フォルダーのコマンドの確認（`layout-approval`）、`verterm status` の行（`control-status`）、長い名前の省略（`long-names`）、狭いウィンドウ（`window-760`・`window-560`・`window-440`、狭いまま開いた右のパネルの `window-overlay`）を撮ります。画面を足したら、`src/mainview/smoke.ts` の `shot()` で撮る場所も足します。

項目ごとに確かめる内容は、次の2つに分けてあります。

- [ターミナルとエージェント](testing-terminal.md)：入出力、描画、日本語入力、キー、マウス、検索、スクロールバック、エージェントの状態、`verterm` コマンド
- [ファイルと画面](testing-app.md)：プレビューと編集、ファイル操作、git、設定、分割とタブ、使用量、ブラウザー

新しく足した項目は、次のとおりです。

| 項目 | 確かめること |
| --- | --- |
| line-middles | タブ、グループの行、ペインの見出し、ファイルと変更の一覧で、文字・アイコン・印・バッジの縦の中央が 1.1px 以内にそろっている（文字は大文字の高さの中央で測る） |
| statusbar | スリープの抑止の切り替え（本物のコマンドは動かさない）、ポートの一覧と内蔵ブラウザーでの表示、CPU とメモリーの計測と一覧、設定で隠せること |
| jump-anywhere | ボタンとショートカットで開き、グループの名前で探して移れる |

色・文字の大きさ・角の丸みをトークン（`src/mainview/index.css` の `:root`）以外に直接書いていないかは、`npm run typecheck` の中の `scripts/check-style.mjs` が確かめます。

## CI

`.github/workflows/ci.yml` が、型の検査を `ubuntu-latest` で行い、通ったらスモークテストを実行します。main への push と手動の実行では `macos-latest` と `windows-latest` の両方で、プルリクエストでは `windows-latest` だけで動きます（下に挙げるビルドの設定などを変えたときは、`macos-latest` でも動きます）。macOS の分は、プルリクエストを出す前に手元で `npm run smoke` を実行して確かめる決まりです（[AGENTS.md](../AGENTS.md)）。下書きのプルリクエストでは動かず、レビュー待ちにしたときに動きます。アプリを壊しようのない変更だけのときは動きません。対象は、ルートの `*.md`、`docs/`、`LICENSE`、Issue・PR のテンプレート、`.github/dependabot.yml`、`.github/workflows/pr-review.yml`、`.claude/` です（`samples/` の Markdown はテストの入力なので動きます）。スモークテストのあとに、配布用のビルド（`npm run build`）が通ることも確かめます。macOS では、配布用のアプリの `Info.plist` にマイクとほかのアプリの操作の使用目的があること、アプリ全体に署名が付き、アプリを ID で見分ける指定が入っていることも確かめます。配布用のビルドは、スモークテストのビルドと設定だけが違うので、プルリクエストでは、ビルドの設定・ツールチェーン・依存（`electrobun.config.ts`、`hutch.config.ts`、`verterm.config.ts`、`package.json`、`package-lock.json`、`.nvmrc`、`tsconfig.json`、`scripts/`、`ci.yml`）を変えたときだけ、macOS と Windows の両方で実行します。main への push では毎回実行します。結果の JSON は Artifacts に残ります。

`.github/workflows/pr-review.yml` は、同じリポジトリ内から作成されたプルリクエストの差分を Claude にレビューさせ、指摘を1件のレビューコメントとして投稿します（[knk1313/pr-review](https://github.com/knk1313/pr-review)）。何を問題とみなすかは、ベースのブランチの `REVIEW.md` に従います。下書き、`skip-review` ラベル付き、フォークからのプルリクエスト、および Dependabot のプルリクエストはレビューしません。リポジトリのシークレットに `ANTHROPIC_API_KEY` が必要です。

## 手動

1. `npm run dev` で起動する。
2. ⌘D と ⌘⇧D で分割し、⌥⌘矢印で移動する。
3. ⌘P でファイルを開き、編集して ⌘S で保存する。
4. ターミナルで `cd` して、タブ名とグループの行の名前が変わるのを見る。
5. 別のワークスペースに切り替えてから、元のターミナルで通知を出す（`sleep 3; printf '\033]9;done\007'`）。
6. ⌘⇧L でブラウザーを開く。

## 部品のキャンバス

`npm run canvas` で、画面の部品（アイコンボタン、バナー、トースト、右クリックメニュー、検索欄、設定の入力部品、使用量・Git・通知のパネル、ピッカー）を、種類と状態ごとに並べたページが `http://127.0.0.1:4174/` に開きます（ポートは `CANVAS_PORT` で変えられます）。アプリを起動せずに、見た目と操作を確かめるためのものです。Bun が要ります。

- 部品は `src/mainview` のものをそのまま使います。キャンバスのコードは `canvas/` にだけ置き、部品の側からは読み込みません。
- 部品が呼ぶ `/api/*` には、`canvas/server.ts` が `canvas/fixtures.ts` の作り物のデータを返します。書き込みの要求はすべて断るので、ファイルや設定、アカウントには触れません。使用量のパネルのサービス名だけは、押すと外部のページを新しいタブで開きます。
- 空いているところをドラッグするかホイールで移動し、Ctrl＋ホイールかピンチで拡大・縮小します。キャンバスにフォーカスがあるときは、矢印で移動、`+` と `-` で拡大・縮小、`0` で 100% に戻し、`F` で全体を表示します。表示の位置だけを `localStorage` に保存します。
