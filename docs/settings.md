# 設定

⌘,（またはサイドバー上部の歯車）で設定を開きます。変更はその場で反映され、`~/.green/config.json` に保存されます。

| 項目 | 内容 |
| --- | --- |
| 外観 | テーマ（Green、Mono、Dracula、Nord、Tokyo Night、Catppuccin Mocha、Gruvbox Dark、One Dark、Solarized Dark、Monokai、GitHub Dark）と、色ごとの調整 |
| ターミナル | フォント、文字の大きさ、カーソルの点滅、シェル、さかのぼれる行数 |
| ファイル | ターミナルの隣に開く、外部の変更の読み込み、自動保存、隠しファイル、ツリーに出さない名前 |
| 全般 | 前回の状態の復元、起動時に開くフォルダー、AI の使用量の表示、デスクトップ通知 |
| キーボードショートカット | 操作ごとのキー。クリックして新しい組み合わせを押す |

テーマは、ターミナルの背景・文字・16色とアクセントの組み合わせで、選ぶとその場で切り替わります。既定の Green は、アクセントを除いて彩度のないグレーです。用意しているのは暗いテーマだけです。テーマの定義は `src/shared/themes.ts` にあります。シェルとさかのぼれる行数は、新しく開くターミナルから反映されます。

既定値は `green.config.ts` にあります。型は `src/shared/config.ts` の `GreenConfig` です。`~/.green/config.json` には、既定値と違う項目だけが入ります。手で書いても構いません。

```json
{
  "theme": { "accent": "#00C853" },
  "terminal": { "fontSize": 14, "shell": "/opt/homebrew/bin/fish" }
}
```

ターミナルの文字そのものを緑にしたいときは、`terminal.foreground` に色を指定します。
