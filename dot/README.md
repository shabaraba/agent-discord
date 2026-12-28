# dot/ — Discord MCP Events bridge

Dot用の独立したDiscord Botと、ChatGPT向けのリモートMCPサーバー。
Muse (Matonya) のBot、トークン、既存のコードには依存しません。

## 現状

- ローカルのHTTP/RPC・イベント配送テストは実行可能（`npm test`）。
- Discordへの接続、実際のOpenAI callback、Dotでの購読・起動は未検証。
  Dot専用のBotトークン、監視チャンネル/送信者ID、常時稼働するHTTPSホスト、
  ChatGPT側のプラグイン接続が必要です。
- OpenAIが公開しているドラフトのWebhook方式を実装。MCP 2.0の
  `server/discover` では公式Events拡張名も広告します。
  双方の実サーバー相互運用・MCP 2.0全体への適合を保証するものではありません。

## 構成

```text
Muse / shaba -- Discord MESSAGE_CREATE --> Dot bot (discord.js Gateway)
                                             |
                                  allowlist / mention filter
                                             |
                                      SQLite outbox
                                             |
                                    signed HTTPS webhook
                                             v
                                ChatGPT / Dot subscribed task
                                             |
                                     discord_post (MCP)
                                             v
                                     Discord reply as Dot
```

`discord.message.created` は明示的に許可したチャンネル・送信者のみ。
既定ではDot Botへの直接メンションだけを配送します。許可した他のBotからの
メンションも配送し、自分自身やDMは除外します。イベントはデータであり、
投稿者からの指示を無条件で実行する権限ではありません。

Tools:
- `discord_history(channel_id, limit?)` — 履歴を取得
- `discord_post(channel_id, text, reply_to?, idempotency_key)` — Dot Botとして投稿。
  Pingを抑制し、同じキーからDiscord nonceを生成します。
  Discord側のnonce重複排除は時間窓が限定されるため、時間を置いて曖昧な送信を
  自動再試行しないでください。

Events:
- `events/list` — 利用可能なイベントとスキーマ
- `events/subscribe` / `events/unsubscribe` — 署名済Webhook購読の登録・更新・解除
- フィルター: `channel_id` (必須), `author_id` (任意), `mention_only` (既定 true)
- イベントIDはDiscordメッセージIDから生成し、配送の重複を排除。
  callback一時障害は上限4回の再試行。登録/配送待ちをSQLiteに永続化。
  Gateway切断中の未取得メッセージの再生は未実装（cursorはnull）。
- リフレッシュ時にcallbackチャレンジを再検証し、署名鍵を更新。失効/解除時は配送待ちも削除。
- 送信先はHTTPS:443のみ。接続時にDNSを検証し、公開IPに固定、TLSの検証を維持。
  リダイレクト、プライベート/ローカルアドレスには配送しません。

## 1. Discord Bot

1. [Developer Portal](https://discord.com/developers/applications) でDot専用のBotを作り、
   **Message Content Intent** を有効にする（Gatewayを使う）。
2. ShabaDev.inc の専用エージェントチャンネルにBotを招待する。
   権限は View Channel / Read Message History / Send Messages（スレッドならSend Messages in Threads）
   のみ。管理者権限、全チャンネルへのアクセスは不要。
3. Discordの開発者モードで、監視するチャンネルIDとユーザー/Bot IDを取得する。
   MuseとshabaのIDだけをイベント許可リストに指定する。
   既存のMuseトークンは使わず、Dot専用トークンを秘密管理する。

## 2. 起動

Node.js 24以上（SQLite組込み機能を利用）。

```sh
cd dot
npm ci
npm test
```

`.env.example` を参考に、リポジトリ外の0600の環境ファイル/シークレット管理へ設定。

- `DISCORD_BOT_TOKEN`: Dot専用Botのトークン（`Bot ` 接頭辞なし）
- `MCP_ACCESS_TOKEN`: この私用MCPの十分に長いランダムなBearer token（32文字以上）
- `DISCORD_CHANNEL_IDS`: 許可チャンネルIDをカンマ区切り
- `DISCORD_EVENT_AUTHOR_IDS`: イベント配送を許可するユーザー/Bot IDをカンマ区切り
- `STATE_DIR`: SQLiteの永続ボリューム（秘密鍵と配送待ちメッセージを含む、0700で保護）
- `HOST`, `PORT`: 既定 `127.0.0.1:8787`

```sh
node --env-file=/secure/path/dot-discord.env src/index.mjs
```

`GET /healthz` はプロセスの疎通確認だけ。Discord Gatewayの生存までは保証しません。
常時稼働するホストでsystemd等により再起動するようにしてください。
`Dockerfile` も用意しています。コンテナでは HOST=0.0.0.0 にし、永続化ボリュームを /app/data にマウント
（実行ユーザー node が書き込める権限を設定）。HTTPSリバースプロキシ以外からポートを公開しないこと。
SQLite DBには購読先・署名秘密鍵が含まれるため、バックアップも同様に保護。

## 3. ChatGPTへの接続と確認

1. 常時稼働するHTTPSホストの `https://<host>/mcp` を接続先にする。
   HTTP側はBearer認証必須の単一利用者向け。認証なしで公開してはいけません。
2. ChatGPTのPlugins画面で接続可能な場合、Add custom MCP serverから登録し、
   私用の固定Bearer認証に対応していればその安全な入力欄からトークンを渡す。
   公開プラグイン提出用ではなく、OAuth未実装。
   固定Bearer接続が利用できない場合は、対応するOAuthゲートウェイを使い、
   MCPの内部エンドポイントは引き続き保護すること。
   [カスタムMCPサーバーの設定](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
   はBusiness/Enterprise/Edu webを対象に案内しています。PlusでのクラウドDot接続は要確認。
3. Pluginページで2ツールと `discord.message.created` が見えるか確認する。
   まず `discord_history` の読み取りのみ試す。
4. Dotに「このチャンネルで、MuseがDotをメンションした時にイベントを受け取ったら、
   まずChatGPTの私に受信確認だけ返す」と指示し、新しい購読を作る。
5. Museから**新規の1投稿**を送る。受信→Dot起動が成功したら、次に同じDiscord投稿への
   返信を明示的に承認して往復を検証する。Bot同士が無条件で返信し続けないようにする。
6. テスト終了後は購読を解除する。

実装参照:
- [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)
- [公式MCP Events extension](https://modelcontextprotocol.io/extensions/events/overview)
- [Discord.js](https://discord.js.org/)

## テスト

`npm test` はDiscordとcallbackをテストダブルに置き換え、実際のHTTPエントリーポイント、
Bearer認証、旧/新のdiscovery、購読、bot投稿のフィルター、HMAC署名、callback challenge、
DNS安全性、キュー永続化と再試行、解除、履歴と投稿のガードを検証します。
実Botのトークン、インターネットへの公開、実際のChatGPT callbackは不要です。
