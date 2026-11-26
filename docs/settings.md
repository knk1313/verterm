# 設定

⌘,（またはサイドバー上部の歯車）で設定を開きます。変更はその場で反映され、`~/.verterm/config.json` に保存されます。

| 項目 | 内容 |
| --- | --- |
| 外観 | テーマ（verTerm、Mono、Dracula、Nord、Tokyo Night、Catppuccin Mocha、Gruvbox Dark、One Dark、Solarized Dark、Monokai、GitHub Dark）と、色ごとの調整 |
| ターミナル | フォント、文字の大きさ、カーソルの点滅、シェル、さかのぼれる行数 |
| ファイル | ターミナルの隣に開く、外部の変更の読み込み、自動保存、隠しファイル、ツリーに出さない名前 |
| 全般 | 前回の状態の復元、ターミナルの文字の復元と行数（既定はオフ。[機能の説明](features.md#ターミナルの文字の復元)）、起動時に開くフォルダー、AI の使用量の表示、Claude Code と Codex CLI の状態の表示（フックの登録）、デスクトップ通知 |
| キーボードショートカット | 操作ごとのキー。クリックして新しい組み合わせを押す |

テーマは、ターミナルの背景・文字・16色とアクセントの組み合わせで、選ぶとその場で切り替わります。既定の verTerm は、アクセントを除いて彩度のないグレーです。用意しているのは暗いテーマだけです。テーマの定義は `src/shared/themes.ts` にあります。シェルとさかのぼれる行数は、新しく開くターミナルから反映されます。

既定値は `verterm.config.ts` にあります。型は `src/shared/config.ts` の `VertermConfig` です。`~/.verterm/config.json` には、既定値と違う項目だけが入ります。手で書いても構いません。JSON として読めないときや、既定値と形の違う値・知らない項目があるときは、その部分を既定値にして起動し、画面に知らせを出します。そのまま設定を変えて保存すると、元のファイルを `config.json.broken-<時刻>` として残してから書き直します。

```json
{
  "theme": { "accent": "#00C853" },
  "terminal": { "fontSize": 14, "shell": "/opt/homebrew/bin/fish" }
}
```

ターミナルの文字そのものを緑にしたいときは、`terminal.foreground` に色を指定します。

## 旧名（Green）からの引き継ぎ

このアプリは以前 Green という名前で、設定と状態を `~/.green` に置いていました。起動したときに `~/.verterm` がなく `~/.green` があれば、`~/.green` の中身を `~/.verterm` にコピーします。`~/.green` は消さずに残します。コピーした `config.json` のテーマが旧名の `green` なら、`verterm` に直します。スモークテストでは引き継ぎをしません。

Claude Code に登録したスクリプト（ステータスラインとフック）が `~/.green` のままのときは、未登録として扱います。使用量のパネルの「使用率を表示する」と、設定の「Claude Code の状態を表示する」の「登録する」を押すと、`~/.claude/settings.json` の中の `~/.green/...` のパスを `~/.verterm/...` に置き換えます。項目は増やしません。押すまでの間も、古いフックからの状態の報告は受け付けます。環境変数 `GREEN_WORKSPACE` も、当面は `VERTERM_WORKSPACE` と同じに扱います（両方あれば `VERTERM_WORKSPACE` が優先です）。
