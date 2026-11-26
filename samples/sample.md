# verTerm サンプル

これは **verTerm** の Markdown プレビュー確認用ファイルです。右上の「編集」でそのまま書き換えられます。

> ターミナルで AI エージェントがこのファイルを書き換えると、プレビューは自動で更新されます。

## コードブロック

```ts
interface Pane {
  id: string;
  tabs: Tab[];
}

export function greet(name: string): string {
  return `Hello, ${name}!`;
}
```

```bash
npm install
npm run dev
```

## 表

| 機能 | 実装 |
| --- | --- |
| ターミナル | ghostty-web (libghostty-vt) |
| Markdown | markdown-it + highlight.js |
| PDF | pdf.js |

## 図と数式

```mermaid
flowchart LR
  T[ターミナル] --> A[エージェント]
  A --> F[ファイル]
  F --> P[プレビュー]
```

オイラーの等式 $e^{i\pi} + 1 = 0$ と、ブロックの数式です。

$$
\int_0^1 x^2 \, dx = \frac{1}{3}
$$

## タスク

- [x] Markdown を表示する
- [ ] PDF を検索する

## リンクと画像

- 相対リンク: [docs/notes.md](docs/notes.md)（verTerm 内で開きます）
- 外部リンク: <https://ghostty.org>（既定のブラウザーで開きます）
- 同じフォルダーの PDF: [sample.pdf](sample.pdf)

![logo](docs/logo.svg)

<div align="center">
<sub>HTML も表示できます（中央寄せ）</sub>
</div>

<!-- このコメントは表示されません -->

1. 番号付きリスト
2. `inline code`
3. ~~取り消し線~~
