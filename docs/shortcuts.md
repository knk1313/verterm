# ショートカット

cmux と同じ割り当てを基本にしています。設定画面の「キーボードショートカット」か、`~/.verterm/config.json` の `keys` で変更できます（既定値は `verterm.config.ts`）。

| 操作 | macOS | Windows |
| --- | --- | --- |
| 新しいワークスペース | ⌘N | Ctrl+Shift+N |
| ワークスペースを閉じる | ⌘⇧W | Ctrl+Shift+Alt+W |
| ワークスペースを番号で選ぶ（9は最後） | ⌘1〜⌘9 | Ctrl+Shift+1〜9 |
| 次/前のワークスペース | ⌃⌘] / ⌃⌘[ | Ctrl+Shift+] / [ |
| ワークスペースを左へ/右へ移動（↑が左、↓が右） | ⌃⌘↑ / ⌃⌘↓ | Ctrl+Shift+↑ / ↓ |
| 新しいタブ（ターミナル） | ⌘T | Ctrl+Shift+T |
| タブを閉じる | ⌘W | Ctrl+Shift+W |
| 次/前のタブ | ⌘⇧] / ⌘⇧[、⌃Tab / ⌃⇧Tab | Ctrl+Shift+Alt+] / [、Ctrl+Tab / Ctrl+Shift+Tab |
| タブを番号で選ぶ | ⌃1〜⌃9 | Alt+1〜9 |
| 右に分割 | ⌘D | Ctrl+Shift+D |
| 下に分割 | ⌘⇧D | Ctrl+Shift+Alt+D |
| ペイン間の移動 | ⌥⌘←→↑↓ | Ctrl+Shift+Alt+矢印 |
| ターミナル一覧の表示切り替え | ⌘B | Ctrl+Shift+B |
| 右のパネルの表示切り替え（開くとツリーにフォーカス） | ⌘⇧E | Ctrl+Shift+Alt+E |
| フォルダーを開く | ⌘O | Ctrl+Shift+O |
| クイックオープン | ⌘P | Ctrl+Shift+P |
| 全文検索 | ⌘⇧F | Ctrl+Shift+Alt+F |
| ファイル内検索（ターミナルではスクロールバックも検索） | ⌘F | Ctrl+Shift+F |
| 保存（エディターの中） | ⌘S | Ctrl+S |
| 通知の一覧 | ⌘I | Ctrl+Shift+I |
| 最新の未読通知へ | ⌘⇧U | Ctrl+Shift+Alt+U |
| ブラウザーを右に開く | ⌘⇧L | Ctrl+Shift+Alt+L |
| ターミナルにフォーカス | ⌃` | Ctrl+` |
| コマンドパレット（全操作を名前で実行） | ⌘⇧P | Ctrl+Shift+Alt+P |
| 拡大 / 縮小 / 元に戻す | ⌘= / ⌘- / ⌘0 | Ctrl+Shift+= / - / 0 |
| ターミナルの画面を消去 | ⌘K | Ctrl+Shift+K |
| 設定 | ⌘, | Ctrl+Shift+, |
| 終了（未保存の変更があれば確認） | ⌘Q（メニュー） | ウィンドウを閉じる |

ワークスペースを左へ/右へ移動する Ctrl+Shift+↑ / ↓（Windows）は、ターミナルの中のアプリ（エディターの選択の広げ方など）には届きません。使うアプリとぶつかるときは、設定で割り当てを変えてください。

Windows と Linux には Cmd キーがないため、`cmd` を Ctrl+Shift に、その組み合わせの中の `shift` を Alt に読み替えます。Ctrl+C や Ctrl+W をシェルに渡すためです。
