# WebRTC×SIP ソフトフォン PoC（Asterisk / SIP.js / FastAPI + ARI）

ブラウザの WebRTC と PBX（Asterisk）の SIP をつなぐソフトフォンと、リストへの大量発信ジョブを、
動作確認のために作った検証用実装です。ローカルの Docker だけで再現でき、自動テストで動作を確認しています。

- ソフトフォン（React + TypeScript + SIP.js）: 登録、発信・着信、保留・再開、ブラインド転送、消音、DTMF、切断
- 通話制御の可視化: SIP メッセージのログ（全文表示）、状態遷移、終了理由、通話履歴
- 通話品質: getStats による RTT・ジッタ・損失率・推定 MOS・受信音量・選択された ICE 候補ペア
- 障害の検知: 認証失敗、ICE/SDP 交渉失敗、応答後に ICE がつながらない場合の切断
- 大量発信（Python FastAPI + Asterisk ARI）: 同時発信数の上限、発信レート（CPS）の上限、再発信、結果の記録（SQLite）、CSV 出力、一覧画面

![通話中の画面](docs/screenshots/03-connected.png)

## 構成

```
 ブラウザ（React + SIP.js）                      Docker
┌───────────────────────────┐         ┌────────────────────────────────────┐
│ ソフトフォン 1001/1002/1003 │ SIP/WS  │ Asterisk 22（PJSIP）                │
│  ・SIP over WebSocket ─────┼────────▶│  :8088 /ws   SIP over WebSocket     │
│  ・WebRTC 音声 ────────────┼────────▶│  :10000-10049/udp  RTP（DTLS-SRTP） │
│  ・getStats で品質表示      │ RTP/UDP │  内線 1001-1003 / 7000 エコー        │
│ 大量発信の画面 ─────┐       │         │  7001 音声再生 / sim-customers       │
└────────────────────┼──────┘         │  :8088 /ari  ARI（REST + WebSocket）│
                     │ /api（Vite proxy）└───────────────▲────────────────────┘
                     ▼                                  │ ARI
              ┌──────────────────────────────┐          │
              │ dialer（FastAPI :8000）        │──────────┘
              │  発信ジョブ / 同時発信数・CPS制御 │  Local/<番号>@sim-customers へ発信
              │  再発信 / SQLite に結果記録      │
              └──────────────────────────────┘
```

```mermaid
sequenceDiagram
  participant A as ソフトフォン A(1001)
  participant P as Asterisk
  participant B as ソフトフォン B(1002)
  participant C as ソフトフォン C(1003)
  A->>P: INVITE 1002（401 → 認証付きで再送）
  P->>B: INVITE
  B-->>P: 180 Ringing / 200 OK
  P-->>A: 180 Ringing / 200 OK
  Note over A,B: WebRTC 音声（DTLS-SRTP, ICE）
  B->>P: re-INVITE（sendonly）= 保留 → A には保留音
  B->>P: re-INVITE（sendrecv）= 再開
  B->>P: REFER（Refer-To: 1003）
  P-->>B: 202 Accepted
  B->>P: BYE（転送元は離脱）
  P->>C: INVITE（A を 1003 へ）
  C-->>P: 200 OK
  Note over A,C: A と C が通話
  A->>P: BYE
  P->>C: BYE
```

### 内線と番号

| 番号 | 内容 |
|---|---|
| 1001 / 1002 / 1003 | WebRTC 内線（パスワードは `pass1001` など。検証用の固定値） |
| 7000 | エコー（自分の声が返る。送受信の両方向の確認用） |
| 7001 | 音声再生（相手の音が聞こえるかの確認用） |
| 0X…（例 0901000005） | 模擬の顧客番号。末尾 0-4 応答 / 5-6 話中 / 7-8 応答なし / 9 回線混雑 |

## 起動方法

必要なもの: Docker（Docker Desktop / colima など）、Node.js 20 以上、（テストを動かす場合）uv

```bash
# 1. Asterisk と dialer を起動
docker compose up -d --build

# 2. ソフトフォンの画面を起動
cd web
npm install
npm run dev
# → http://localhost:5173 を開く（大量発信は画面右上の「大量発信」）
```

使い方:
1. 内線 1001 を選んで「登録」→「登録済み 1001」になる
2. 7000 に発信 → 自分の声が返ってくる（マイクの許可が必要）
3. 別のブラウザ（またはシークレットウィンドウ）で `http://localhost:5173/?ext=1002&autoreg=1` を開き、1001 から 1002 に発信 → 応答 → 保留・再開・転送を試す
   （1台の PC で2つの通話をするとハウリングするため、片方はミュートかヘッドホンを推奨）

URL パラメータ: `ext`（内線）、`autoreg=1`（自動登録）、`dial`（発信先の初期値）、`ice=relay`（TURN 経由のみ）、`turn`、`pw`、`view=dialer`

## テスト

```bash
# E2E（Playwright。Chromium で 2〜3 タブを別内線として動かす）
cd web
npx playwright install chromium
npx playwright test          # 結果: web/playwright-report/、録画: web/test-results/

# Python（発信エンジンの単体テスト + 起動中の Asterisk への結合テスト）
cd dialer
uv run --python 3.12 --group dev pytest -v
```

| テスト | 確認すること |
|---|---|
| E2E 01 | 登録 → 7000 に発信 → 受信音量とパケット数で音声の往復を確認 → 推定 MOS > 4.0 → 切断 → SIP ログに INVITE/200/BYE |
| E2E 02 | 1001→1002 の発着信（180/200）、双方向の音声、保留（re-INVITE sendonly）と相手側の保留音、再開、REFER によるブラインド転送、転送先 1003 との通話、切断の伝わり方 |
| E2E 03 | 障害の再現: パスワード誤り → 401 で登録失敗を表示 |
| E2E 04 | 障害の再現: TURN に届かない設定（relay のみ）→ ICE 候補なしのオファー → SDP/ICE 交渉失敗を検知して切断し、理由を履歴に残す |
| E2E 05 | 大量発信: 20 件を同時発信数 4 で発信 → 発信中が 4 で頭打ち、最大値 4 → 末尾に応じた結果（応答 10 / 話中 4 / 応答なし 4 / 混雑 2）→ 再発信を含む試行 30 回 → CSV 30 行 |
| pytest（12件） | 同時発信数の上限、再発信と打ち切り、再発信待ちが枠を占有しないこと、CPS 制限、停止時の取り消し、例外時の記録、Q.850 切断理由の判定、API と CSV |
| pytest 結合（1件） | 起動中の Asterisk に ARI で実際に発信し、応答・話中（17）・応答なし（19）・混雑（34）を判定 |

直近の結果は [docs/e2e-result.txt](docs/e2e-result.txt) と [docs/pytest-result.txt](docs/pytest-result.txt)、画面は [docs/screenshots/](docs/screenshots/) にあります。

## 設計の判断

ソフトフォン
- **SIP.js（0.21）を採用**: TypeScript で書かれ、Inviter / Invitation / Registerer の API で発着信・re-INVITE・REFER を素直に書ける。SIP の生ログを `logConnector` で取り出せるので、画面に SIP ログを出せる。
- **状態を1か所に集約**: `Softphone` クラスが登録状態・通話フェーズ・SIP ログ・品質をまとめて持ち、React は `useSyncExternalStore` で読むだけにした。UI と SIP 処理を分け、テストからも同じ状態（`window.__phone`）を読めるようにした。
- **通話フェーズを SIP の応答と対応付ける**: calling（INVITE〜100）→ ringing（180/183）→ active（200/ACK）→ held（re-INVITE sendonly）→ transferring（REFER）→ ended。終了理由（相手の BYE、4xx/6xx、取消、転送、ICE 失敗）を必ず残し、問い合わせ時に「なぜ切れたか」を追えるようにした。
- **保留は re-INVITE（sendonly）**、転送は **REFER によるブラインド転送**。REFER が 202 で受け付けられたら転送元から BYE して離脱する（Asterisk は転送元をすぐには切らなかったため。下記「検証で分かったこと」）。
- **1端末1通話**: 通話中の着信は 486 Busy Here で断る。複数回線（キャッチホン・打診転送）は今後の課題。
- **無音通話の防止**: 応答後 8 秒以内に ICE が connected にならなければ切断し、理由を記録する。

PBX（Asterisk）
- PJSIP の `webrtc=yes` で DTLS-SRTP・ICE・AVPF・rtcp-mux をまとめて有効化。コーデックは opus と ulaw。
- **RTP のポート範囲を 10000-10049 に固定**して Docker で公開。本番では範囲を同時通話数に合わせて広げる。
- **設定ファイルをイメージに含める**（ボリュームのマウント先に依存せず、どの環境でも同じ設定で起動するため）。
- 大量発信の発信先は、実キャリアの代わりに `sim-customers` コンテキストで模擬（応答・話中・応答なし・混雑）。

大量発信（dialer）
- **発信の実行（Originator）とジョブ制御（CampaignRunner）を分離**: ARI 実装と偽実装を差し替えられるため、Asterisk なしで同時発信数・再発信の制御を単体テストできる。
- **同時発信数は asyncio.Semaphore** で「呼び出し中＋通話中」の数を制限。**再発信待ちの間は枠を返す**（待ち時間で回線を遊ばせない）。
- **発信レート（CPS）の上限**を別に持つ。キャリアや PBX の受け付け能力を超えた一斉発信を避けるため。
- **結果は Q.850 の切断理由コードで判定**（17 話中 / 19 応答なし / 34 混雑 / 16 正常切断）。試行ごとに記録し、最終結果と分けて保存する（後から「何回目にどうなったか」を追える）。
- ARI のイベントは WebSocket 1本で受け、チャネル ID ごとにキューへ振り分ける。切断時は自動で再接続する。ARI のアプリ名はプロセスごとに一意にする（同名だと後の接続にイベントを奪われるため）。
- 応答後は音声を再生し、再生終了か最大通話時間（既定 8 秒）で切断する（AI 自動発信の音声案内を想定）。

## 検証で分かったこと（実測と対応）

| 事象 | 原因 | 対応 |
|---|---|---|
| 着信側のブラウザが INVITE に反応しない（ログ上は受信済み） | コンテナ既定のホスト名（数字始まりの16進）が From/Contact に入り、SIP.js が From ヘッダーを解析できず破棄していた | コンテナのホスト名を固定し、`default_from_domain` を設定。SIP.js の警告をコンソールに出すようにした |
| 自動テストで音声が通らない（ICE 失敗） | Chrome はマイクの許可がないと host 候補を mDNS 名（xxx.local）で隠す。Asterisk はこれを解決できない | テストのブラウザにマイクの許可を与える。実運用でもマイク許可後に発信する。社内ネットワーク越しでは TURN を用意する |
| ローカルの Docker（VM 上）でも RTP が通るか | RTP 範囲の固定と公開だけで通った（選択された候補ペアは host udp ⇄ prflx udp）。TURN や external_media_address は不要だった | 本番（NAT 越し）では external_media_address / TURN が必要になる想定（AWS 構成案参照） |
| 転送元が通話に残る | REFER の 202 Accepted 後も、Asterisk は転送元をすぐには切らない | 202 を受けたら転送元から BYE する |
| 話中・混雑が「失敗」と判定される | 模擬の話中が呼び出し時間より長く鳴り、発信側のタイムアウトで切れて理由コードが 0 になった | 模擬側を即座に 17/34 で切断するよう修正。理由コードと経過時間の両方で判定 |
| TURN に届かない設定で発信すると即切断 | ICE 候補のないオファーに、Asterisk が ice-ufrag のない応答を返し、ブラウザが応答 SDP を拒否 | 失敗理由を「SDP/ICE 交渉失敗」として表示・記録。切り分けチェックリストに追加 |
| 大量発信がすべて「イベント待ちタイムアウト」で失敗 | 別プロセス（結合テスト）が同じ ARI アプリ名で WebSocket を張り、イベントがそちらにだけ届くようになった | ARI のアプリ名をプロセスごとに一意にした |
| ヘッドレス Chromium で偽マイク（--use-fake-device-for-media-stream）の getUserMedia が応答しない | 実行環境（macOS）依存と思われる | テストでは getUserMedia を WebAudio の発振音に置き換えた偽マイクを注入（`web/e2e/fake-mic.js`） |

障害の切り分け手順は [docs/troubleshooting.md](docs/troubleshooting.md) にまとめています。

## 制約（この PoC で扱っていないこと）

- WSS（TLS）: ローカルは `ws://localhost`（ブラウザが安全なコンテキストとして扱う）で検証した。本番は wss:// が必須（下記の設定例）。
- 実キャリア（SIP トランク）との接続、電話番号での発着信はしていない。発信先は模擬。
- 複数回線・打診転送（アテンデッド転送）・録音・キュー（ACD）・オペレーターへの接続（プログレッシブ発信）は未実装。
- 品質の数値はローカル環境（遅延・損失がほぼない）での値。推定 MOS は簡略化した E-model による目安。
- 負荷試験（数百同時通話）はしていない。dialer の同時発信は 1 プロセス内の制御。

WSS の設定例（Asterisk）:

```ini
; http.conf
[general]
tlsenable = yes
tlsbindaddr = 0.0.0.0:8089
tlscertfile = /etc/asterisk/keys/fullchain.pem
tlsprivatekey = /etc/asterisk/keys/privkey.pem

; pjsip.conf
[transport-wss]
type = transport
protocol = wss
bind = 0.0.0.0
```

## AWS に載せる場合の構成案（未実装・文書のみ）

```
                       Route 53
                          │
   ブラウザ ──WSS(443)──▶ NLB（TLS 終端 or TCP パススルー）──▶ Asterisk（EC2、Elastic IP）× N
      │                                                          │  external_media_address = EIP
      └────────── RTP/UDP（SRTP）直接 ─────────────────────────▶│  RTP 範囲をセキュリティグループで許可
      └── TURN（UDP/TCP 3478, TLS 443）──▶ coturn（EC2、EIP）──▶│
                                                                 │ ARI（VPC 内のみ）
   管理画面 ─▶ ALB ─▶ ECS Fargate: dialer API / ワーカー ──────────┘
                         │  発信ジョブは SQS に積み、ワーカーが同時発信数・CPS を守って発信
                         ▼
                 RDS（PostgreSQL）: ジョブ・試行・結果      CloudWatch: 同時通話数、RTCP 品質、失敗率
```

- **Asterisk は EC2（またはホストネットワークの ECS on EC2）**: RTP は多数の UDP ポートを使い、NLB 経由では扱いにくいため、メディアはインスタンスの EIP へ直接流す。シグナリング（WSS）だけ NLB に載せる。
- **NAT 越え**: `external_media_address` / `external_signaling_address` に EIP を設定。社内ネットワークなど UDP が通らない利用者向けに coturn（TCP/TLS 443）を用意する。
- **スケール**: Asterisk は通話の状態を持つため、台数を増やす場合は前段に SIP プロキシ（Kamailio 等）を置いて振り分け、入れ替え時は新規通話を止めてから切り離す（ドレイン）。
- **大量発信**: ジョブを SQS に積み、ワーカーが全体の同時発信数・CPS を共有のカウンタ（Redis 等）で守る。結果は RDS に保存し、CSV は S3 に出力。
- **監視**: ARI / AMI からチャネル数、RTCP の損失・ジッタ、SIP の 4xx/5xx 率、ICE 失敗率をメトリクス化し、アラームを設定。

## ディレクトリ

```
asterisk/   Dockerfile と設定（pjsip / extensions / http / rtp / ari）
web/        ソフトフォンと大量発信の画面（Vite + React + TypeScript + SIP.js）、E2E テスト（e2e/）
dialer/     大量発信 API（FastAPI + ARI + SQLite）、pytest（tests/）
docs/       切り分けチェックリスト、テスト結果、スクリーンショット
```
