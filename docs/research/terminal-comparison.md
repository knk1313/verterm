# verTerm と既存ターミナルの比較

2026年11月26日。verTerm はコミット `eb37ec3cbc3bb83ab4d8f62994187ef95d7636cb` のコードを対象とした。編集中の差分は集計外。比較先は公式資料で調べ、同一マシンでの操作比較や性能計測は行っていない。

## 結論

cmux から移行するときは、まず日本語入力・クリップボード・代替画面の操作を実機で確認する。#8、#9、#12、#14 の修正はコードに入っているが、合成イベントで確認できる範囲と OS・CLI を通した実操作には差がある。新機能では、過去の出力を探すターミナル内検索と、Claude Code と並べて使う Codex の状態表示を優先する。

| 順位 | 判断 | 体験への影響 / 手間 | 作業と確認条件 |
| --- | --- | --- | --- |
| 1 | 既存の修正を確認し、再現した差を直す | 大 / 小〜中 | #12 はテキスト・画像、⌘V・Edit メニュー・Ctrl+V を分ける。#14 は OS の日本語 IME で候補位置、確定前後の字形と送り、右端の挙動を見る。 |
| 2 | 既存の修正を確認し、再現した差を直す | 大 / 小〜中 | #9 は Claude Code の長い会話をトラックパッドで戻し、通常画面・マウス報告なしの TUI も確認。#8 はペイン間・アプリ間のフォーカス移動で非選択側が点滅しないことを確認。 |
| 3 | ターミナル内検索を足す | 大 / 中 | 表示中の端末と通常画面の履歴を検索し、前後の一致へ移動する。⌘F／Windows の対応キーは既存のファイル内検索とアクティブタブに応じて共有する。 |
| 4 | Codex の状態連携を足す | 大 / 中 | 入力待ちを出力量の推定だけに頼らず、Codex CLI の対応する通知・フックを調査し、実行中と完了を該当ペインに紐づける。 |
| 5 | レイアウト復元に出力履歴を足す | 中 / 中〜大 | 通常画面の履歴を上限付き・任意で復元する。PTY プロセスの再開やエージェント履歴の復帰は別の要求とする。 |
| 6 | 公開 CLI／ソケット、ブラウザー自動操作、カスタムコマンド、Ghostty 設定移行、自動更新、描画基盤の置き換えは今回見送る | 要求未確認 / 中〜大 | CLI／ソケットとブラウザー操作は公開する操作面の設計が要る。Ghostty 設定は対応キーの部分変換が必要。自動更新は配布先と署名が前提。描画変更は計測で効果を確認してから判断する。現状のブラウザー、固定パレット、JSON 設定で基本操作は可能。 |
| 7 | 内蔵 git 書き込み、汎用画像貼り付け、全エージェントの自動再開は今回見送る | 場面限定 / 大 | git の更新操作はシェルで賄える。画像の受け渡しは対象 CLI の契約に依存する。自動再開は各 CLI の起動情報や永続化の扱いが異なる。 |

手間は設計・実装・回帰確認を含む相対見積もり。優先度は複数ペインで Claude Code と Codex を使う頻度と、操作が途切れたときの影響で決めた。

## verTerm の実装とスモークテスト

ファイルは `src/` からの相対パス。スモーク欄は `mainview/smoke.ts` の検査名と到達範囲を示す。Windows 欄はコードの分岐と CI の検査設計から判断し、実機での動作確認とは区別する。ConPTY が使えずパイプにフォールバックすると、全画面 TUI とリサイズは使えない。

| 機能 | コード | スモーク | Windows |
| --- | --- | --- | --- |
| PTY・キー・リサイズ・シェル終了とクローズ | `mainview/terminal.ts`、`mainview/terminal-input.ts`、`bun/{pty,terminals,server}.ts`、`mainview/{layout,workspaces}.ts` | `terminal`、`terminal-input`、`terminal-cleanup`、`close-guard` | ConPTY。Shift+Enter の改行、実行中警告は非対応。プロセス終了確認はテストで省略 |
| 日本語 IME | `mainview/terminal-input.ts` でカーソル位置に入力欄と下線付きの変換表示を重ねる | `terminal-input` の合成 composition、右端、確定文字のシェル到達 | 共通経路。実 IME・候補ウィンドウの外観は未確認 |
| テキスト／画像貼り付け、コピー・選択 | `mainview/terminal-input.ts`、`mainview/terminal.ts`、`bun/menu.ts`。ブラケット貼り付け、文字なしで空のブラケット、全角コピー補正 | `terminal-input`。合成 paste/copy、POSIX でブラケット・画像合図のバイト列。OS の貼り付け操作や画像取り込みまでは未検査 | テキストは経路あり。画像は未確認。Ctrl+V は OS 貼り付け |
| 通常履歴・代替画面・マウス | `mainview/terminal-mouse.ts`、`mainview/terminal.ts`、ghostty-web。SGR＋追跡モードでホイールを報告、それ以外は依存先処理 | `terminal-input` の長い出力、`terminal-mouse` のモード分岐と PTY 到達 | 共通経路。PTY 到達部分は POSIX コマンドを使うため省略 |
| カーソル・描画・フォント | `mainview/{terminal,terminal-input,terminal-render}.ts`、`shared/{config,themes}.ts`。フォーカス時のみ点滅、ghostty-web の Canvas 2D、表示状態に応じた描画抑制 | `terminal-hidden`、`terminal-input`、`settings`。速度・合字・実フォント外観の計測なし | 共通経路。フォールバックは端末環境に依存 |
| ワークスペース・タブ・分割・ドラッグ | `mainview/{workspaces,layout,tab-drag,drag,sidebar}.ts` | `tabs`、`panes`、`layout`、`keyboard`、`accessibility` | 共通経路 |
| セッション／プロジェクト配置の保存 | `mainview/{workspaces,layout,index}.ts`、`bun/{settings,server}.ts`。作業フォルダーとタブ配置を保存 | `session`。保存・読み戻しと配置の再構成 | 共通経路。端末出力・実行中プロセスは全 OS で対象外 |
| プロセス・作業フォルダー・ポート・PR | `bun/{process-info,terminals,osc,git}.ts`、`mainview/sidebar.ts` | `sidebar-info`、`shell-integration` | ps/lsof での検出なし。作業フォルダーは OSC 7/9;9 依存。git／gh 連携はそれぞれのコマンドに依存 |
| エージェント状態・フック・直近応答 | `bun/{agent-hooks,agent-transcript,claude-code,terminals,osc}.ts`、`mainview/sidebar.ts`。Claude Code の登録、OSC 7777、出力ベースの推定 | `agent-state`、`agent-detail`。状態と詳細、プロンプトに戻った時の消去 | POSIX フックの登録とプロセス推定なし。OSC の状態表示経路あり。詳細・プロンプト復帰の一部を省略 |
| ペインの通知・未読一覧・OS 通知 | `bun/{osc,server,terminals}.ts`、`mainview/{notifications,sidebar,layout}.ts` | `notifications`。OSC・未読・切り替え。OS バナーの目視なし | OSC 9 の ConPTY 通過に依存。古い Windows は未確認 |
| Claude／Codex／Copilot の使用量 | `bun/usage/{index,claude,codex,copilot,logs}.ts`、`mainview/usage.ts` | `usage`。表示・応答。各サービスの実アカウントを使う E2E なし | Claude のステータスライン登録なし。ローカルログ経路と gh 経路あり |
| 内蔵ブラウザー・端末リンク | `mainview/viewers/browser.ts`、`mainview/{terminal-links,workspaces}.ts`、`bun/server.ts` | `browser`、`terminal-links` | 共通経路。外部サイトを網羅した検査なし |
| ツリー・ファイル検索・プレビュー／編集・Git | `mainview/{explorer,search-panel,git-panel,watcher,palette}.ts`、`mainview/viewers/`、`bun/{files,roots,git,git-repo,run}.ts` | `explorer`、`file-ops`、`access-control`、`open-beside`、`encoding`、`markdown`、`pdf`、`edit`、`find-in-file`、`quick-open`、`search`、`git` | 共通経路。シンボリックリンク検査は省略。git が必要 |
| パレット・設定・テーマ・キー変更・旧名移行 | `mainview/{index,palette,shortcuts,zoom,theme}.ts`、`mainview/settings/`、`shared/{config,themes,color}.ts`、`bun/{settings,verterm-home}.ts`、`verterm.config.ts` | `keyboard`、`settings`、`accessibility`。旧名移行はスモーク対象外 | 共通経路。Cmd 系を Ctrl+Shift 系へ変換し、OS 用の固定キーもある |
| 起動・ビルド、更新 | `bun/index.ts`、`electrobun.config.ts`、`.github/workflows/ci.yml` | `app-launch`、`startup`。起動時間・メモリ計測なし | macOS／Windows に CI ジョブ。Linux での動作および自動更新は未確認・実装なし |

## 7製品の比較

「ある」は記載した機能がある。「一部」は対応範囲が限定的、または機能はあるが細部の同等性を確認できていない。「ない」は記載した標準機能が対象外、もしくは verTerm のコードに対応経路がない。「未確認」は公式資料で確認できなかった項目で、未実装とは扱わない。複数機能をまとめた行では差をセル内に示す。

| 分類・観点 | verTerm | cmux | Ghostty | iTerm2 | WezTerm | Warp | kitty |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 入力・キー、コピー、選択 | ある・全角補正 | ある・端末選択 | ある・選択／コピー | ある・Copy Mode | ある・Copy/Quick Select | ある・ブロック選択 | ある・選択設定 |
| 入力・日本語変換表示 | 一部・DOM と出力 Canvas、実機差未確認 | 未確認・実 IME | 未確認・実 IME | 未確認・実 IME | 一部・IME 設定、外観未確認 | 未確認・実 IME | 一部・IME 設定、外観未確認 |
| 入力・文字／画像貼り付け | 一部・ブラケット、画像は CLI 合図 | 一部・ブラケット／画像の CLI 別挙動未確認 | 一部・貼り付け設定、画像と CLI の組合せ未確認 | 一部・Paste Special、CLI 画像入力未確認 | 一部・文字貼り付け、画像描画とは別 | 一部・エージェントに画像添付、汎用 CLI 経路未確認 | 一部・貼り付け制御、画像描画とは別 |
| 表示・履歴検索 | 一部・履歴あり、検索なし | ある・端末検索と履歴の復元 | ある・端末検索と履歴設定 | ある・Find、Instant Replay | ある・履歴検索 | ある・Find／ブロック | ある・履歴を pager に渡す |
| 表示・代替画面ホイール／マウス | 一部・SGR 条件付き、他は既定処理 | 未確認・Claude Code の実操作 | 一部・マウス報告設定、対象 CLI 未確認 | 一部・マウス報告設定、対象 CLI 未確認 | 一部・alternate scroll 設定、対象 CLI 未確認 | 一部・全画面 TUI、対象 CLI 未確認 | 一部・マウス操作設定、対象 CLI 未確認 |
| 表示・カーソル | 一部・点滅設定、形の設定なし | 一部・Ghostty 設定、ペイン間の実挙動未確認 | ある・形／点滅 | ある・形／点滅 | ある・形／点滅 | 一部・外観設定、フォーカス差未確認 | ある・形／点滅 |
| 表示・GPU 描画 | ない・専用 GPU レンダラー経路なし、Canvas 2D | ある・libghostty | ある・ネイティブ GPU | ある・Metal オプション | ある・OpenGL／WebGPU 設定 | ある・GPU レンダラー | ある・GPU レンダラー |
| 表示・フォント／合字 | 一部・CSS フォールバック、合字専用制御なし | ある・Ghostty 設定を利用 | ある・codepoint 指定、font-feature | ある・非 ASCII フォント、合字設定 | ある・フォールバック列と合字 | 一部・フォント設定、日本語代替未確認 | ある・字形単位の代替と合字 |
| 構成・ワークスペース、タブ、分割 | ある・縦一覧、ペイン別タブ | ある・縦ワークスペースと surface | 一部・ウィンドウ／タブ／分割 | ある・タブ／分割と Arrangements | ある・mux workspace／タブ／ペイン | ある・タブ／ペインとセッション | 一部・タブ／分割、session で構成 |
| 構成・レイアウト復元 | 一部・再配置、出力／プロセスなし | ある・配置、履歴は best effort、一部 CLI resume | 一部・macOS のウィンドウ状態 | ある・Arrangements、環境依存の復元 | 一部・mux 接続／Lua で再構成 | ある・配置と最近の Blocks | 一部・session ファイルで配置 |
| Agent・状態、通知、フック | 一部・Claude 登録、OSC 通知はペイン／未読／OS、Codex 自動登録なし | ある・Claude／Codex ほか、リング／未読／OS | 一部・汎用端末通知 | 一部・Triggers／通知、エージェント専用状態は未確認 | 一部・OSC 通知／Lua | ある・内蔵と一部外部 CLI の通知 | 一部・OSC 99 とデスクトップ通知 |
| Agent・使用量 | ある・Claude／Codex／Copilot、取得元別 | 未確認・同じ3サービスの使用枠一覧 | ない・汎用端末機能 | 未確認・同等の使用枠一覧 | ない・組み込みダッシュボード | 一部・Warp 自身の利用枠 | ない・組み込みダッシュボード |
| 道具・ブラウザー、ファイルツリー | ある・両方、プレビュー／編集 | 一部・内蔵ブラウザー、verTerm 相当のファイル操作は未確認 | ない・組み込みブラウザー／ツリー | 一部・リンクのブラウザ表示、ファイルツリーは未確認 | ない・組み込みブラウザー／ツリー | 一部・コード編集／ファイル検索、同等ブラウザー未確認 | ない・組み込みブラウザー／ツリー |
| 道具・git、ポート | ある・差分、PR、ポート。Windows はポートなし | ある・ブランチ／PR／ポート | ない・標準の統合一覧 | 一部・Status Bar の git、ポート一覧未確認 | 一部・Lua で状態表示を構成 | 一部・git 情報やプロンプト、ポート一覧未確認 | 一部・タブバー拡張で構成 |
| 自動化・CLI／公開 API | ない・内部 HTTP／WS は UI 用 | ある・CLI／Unix ソケット | 一部・CLI／起動設定、同等ソケット未確認 | ある・Python API | ある・wezterm cli と mux | 一部・Warp CLI／Workflows、端末操作ソケット未確認 | ある・kitten @、ソケット |
| 自動化・パレット／カスタムコマンド | 一部・既定アクションだけ | ある・パレット、設定の commands | 一部・アクション／キーバインド | ある・Command Palette、Profiles／Actions | ある・Launcher、Lua アクション | ある・Palette／Workflows | 一部・kitten／map、同等パレット未確認 |
| 設定・テーマ、キー、他製品設定 | 一部・JSON、テーマとキー、Ghostty インポートなし | ある・cmux JSON と Ghostty 設定 | ある・テキスト設定／テーマ／キー | ある・UI／Dynamic Profiles | ある・Lua／テーマ／キー | ある・UI／YAML テーマ／キー | ある・kitty.conf／テーマ／キー |
| 運用・OS、自動更新 | 一部・macOS／Windows CI、更新なし | ある・macOS、Sparkle | 一部・macOS／Linux、自動更新は配布経路依存 | ある・macOS、更新チェック | 一部・macOS／Linux／Windows ほか、更新経路は配布元依存 | ある・macOS／Linux／Windows、公式配布は自動更新 | 一部・macOS／Linux、更新経路は配布元依存 |
| 運用・起動時間、メモリ | 未計測 | 未計測 | 未計測 | 未計測 | 未計測 | 未計測 | 未計測 |

### verTerm の不足数

行単位の集計。履歴の有無と検索の有無のように、同じ行の下位機能は二重計上していない。「未計測」は不足数に含めない。

| 分類 | ある | 一部 | ない | 未計測 |
| --- | ---: | ---: | ---: | ---: |
| 入力の基本 | 1 | 2 | 0 | 0 |
| スクロールと表示 | 0 | 4 | 1 | 0 |
| 画面の構成 | 1 | 1 | 0 | 0 |
| エージェントとの連携 | 1 | 1 | 0 | 0 |
| ほかの道具との連携 | 2 | 0 | 0 | 0 |
| 操作の自動化 | 0 | 1 | 1 | 0 |
| 設定と移行 | 0 | 1 | 0 | 0 |
| 配布と運用 | 0 | 1 | 0 | 1 |

## ドキュメントとコードの食い違い

| 資料 | 記述 | コードで確認した内容 |
| --- | --- | --- |
| `docs/shortcuts.md` | コマンドパレットから「全操作を名前で実行」 | `mainview/index.ts` は固定 `ACTION_TITLES` から生成し、パレット自身を除外する。番号によるタブ／ワークスペース選択、右クリックのファイル操作なども一覧外。 |
| `docs/shortcuts.md`、`docs/settings.md` | 設定画面と `keys` で操作ごとのキーを変更 | `mainview/shortcuts.ts` の番号移動は `digitJump` に固定され、既定 `keys` にはない。表に載る操作すべてを変更できるわけではない。 |
| `docs/features.md` | Windows ではエージェントの状態が未対応と読める | `bun/agent-hooks.ts` の POSIX フック登録と `bun/process-info.ts` の推定は非対応。OSC による状態の受信経路と共通 UI はあり、`agent-state` の一部は Windows でも省略されない。 |
| `docs/features.md` | 日本語入力の変換表示について説明なし | `mainview/terminal-input.ts` にはカーソル位置の変換表示、下線、右端スクロールが実装済み。記述の不足。 |

## 一次資料

- cmux [公式サイト](https://cmux.com/)・[公式 README](https://github.com/manaflow-ai/cmux)・[セッション復元](https://cmux.com/docs/session-restore)・[CLI](https://cmux.com/docs/cli-reference)・[カスタムコマンド](https://cmux.com/docs/custom-commands)
- Ghostty [概要](https://ghostty.org/docs/about)・[設定リファレンス](https://ghostty.org/docs/config/reference)・[検索追加のリリースノート](https://ghostty.org/docs/install/release-notes/1-3-0)・[ダウンロード](https://ghostty.org/download)
- iTerm2 [機能](https://iterm2.com/features.html)・[公式マニュアル](https://iterm2.com/documentation.html)
- WezTerm [機能と配布](https://wezterm.org/features.html)・[設定リファレンス](https://wezterm.org/config/lua/config/index.html)・[CLI](https://wezterm.org/cli/general.html)
- Warp [マニュアル](https://docs.warp.dev/)・[配布と更新](https://docs.warp.dev/getting-started/quickstart/installation-and-setup)・[パレット](https://docs.warp.dev/terminal/command-palette)・[セッション復元](https://docs.warp.dev/terminal/sessions/session-restoration/)・[エージェント通知](https://docs.warp.dev/agents/capabilities/agent-notifications/)・[外観設定](https://docs.warp.dev/getting-started/quickstart/customizing-warp/)
- kitty [機能](https://sw.kovidgoyal.net/kitty/)・[概要](https://sw.kovidgoyal.net/kitty/overview/)・[設定](https://sw.kovidgoyal.net/kitty/conf/)・[リモート操作](https://sw.kovidgoyal.net/kitty/remote-control)
