# デスクトップのペットへの状態の受け渡し

verTerm のターミナルで動くエージェントの状態を、デスクトップのペット（knk1313/claude-pets。macOS で Claude Code の状態をキャラクターで見せるアプリ）にも出します。ペットが自分では受け取れない Codex CLI などの状態を、verTerm が[エージェントの状態](features-agents.md#エージェントの状態)として受け取ったまま、ペットの状態ファイルに書き出します。

## 書き出す条件

- ペットが入っているときだけ書きます。ペットのフォルダーの `sessions/` があることで判断します。フォルダーは、環境変数 `CLAUDE_PETS_STATE_DIR` があればその値、なければ macOS の `~/Library/Application Support/claude-pets` です。macOS 以外では、環境変数を設定したときだけ書きます（[環境ごとの違い](platforms.md#環境ごとの違い)）
- Claude Code と OpenCode（lca を含む）の状態は書きません。ペットがフックとプラグインで、道具ごとの細かい状態を自分で書くためです。同じ会話のファイルが2つあると、粗いほうの状態が選ばれることがあります

## ファイル

ターミナルごとに `sessions/verterm-<verTerm のプロセス ID>-<ペインの ID>.json` を1つ書きます。形は claude-pets の `docs/state-contract.md`（版1）のとおりです。

| エージェントの状態 | ペットの状態 | 補足 |
| --- | --- | --- |
| 実行中 | `work`（`work_kind` は `misc`） | 道具の種類は分からないため |
| 入力待ち | `perm` | 許可と質問を区別できないため |
| 完了 | `done`（その後 `idle`） | |
| 表示が消えた（終了、シェルに戻った、ペインを閉じた） | `end` | |

- `session_id` は、Codex の会話の ID が分かればその ID、分からなければファイル名と同じ値です
- `event` は `verterm:codex:done` のように、`verterm:` の後にエージェントと状態を続けます
- verTerm を閉じるときに自分のファイルを消します。起動するときは、もう動いていない verTerm が残したファイルを消します。同時に動いている別の verTerm のファイルは残します

## 確かめ方

`npm run smoke` の Codex CLI の確認で、作り物のホームフォルダーに置いたペットのフォルダーに、Claude Code の状態は書かれないこと、完了が `done`、シェルに戻った後が同じ `session_id` の `end` で書かれることを確かめます。python3 があれば、入力待ちが `perm` で書かれること、ペインごとに別のファイルになることも確かめます。
