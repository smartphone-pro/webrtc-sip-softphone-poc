# 障害の切り分けチェックリスト（WebRTC×SIP）

「つながらない」「声が聞こえない」「途中で切れる」を、層ごとに上から順に確認する。
各項目に、この PoC の画面・ログで見る場所を書いている。

## 0. まず集める情報

- 発生日時、内線・番号、発信か着信か、ブラウザと OS、ネットワーク（社内 / 自宅 / モバイル）
- 画面の「終了理由」と「状態遷移」、SIP ログ（該当通話の Call-ID）
- Asterisk 側: `docker logs poc-asterisk`、`pjsip set logger on` で SIP 全文、`rtp set debug on` で RTP

## 1. WebSocket（シグナリングの通り道）

| 症状 | 確認 | よくある原因 |
|---|---|---|
| 登録中のまま / 「WebSocket 接続失敗」 | ブラウザの開発者ツール Network → WS。`curl -i http://<host>:8088/ws` | Asterisk の http.conf（enabled / bindaddr）、ポート未公開、プロキシ・FW が WebSocket の Upgrade を通さない |
| https のページから ws:// に接続できない | コンソールの Mixed Content エラー | 本番は wss:// が必須（http.conf の tlsenable と証明書） |
| しばらくすると切れる | 状態遷移の「WebSocket 切断」 | ロードバランサーのアイドルタイムアウト。keep-alive（SIP.js の CRLF keep-alive / OPTIONS）を短くする |

## 2. 登録（REGISTER）

| 症状 | 確認 | よくある原因 |
|---|---|---|
| 401 が続き「登録失敗」 | SIP ログで REGISTER → 401 → REGISTER（認証付き）→ 401 | パスワード・ユーザー名の誤り、auth の username と endpoint の対応 |
| 403 / 404 | Asterisk ログ `Failed to authenticate` / `No matching endpoint` | endpoint 名と From のユーザー部が一致しない、identify の設定 |
| 登録はできるが着信しない | `pjsip show contacts` に Contact があるか | Contact が古い（max_contacts / remove_existing）、別タブで二重登録 |

## 3. 呼の確立（INVITE）

| 症状 | 確認 | よくある原因 |
|---|---|---|
| 発信側が 100 Trying のまま | 着信側の SIP ログに INVITE が届いているか、コンソールの SIP.js 警告 | 着信側が INVITE を解析できず破棄（例: From のホスト名が不正。実際にこの PoC で発生）、ダイヤルプラン未定義 |
| 404 / 484 | Asterisk ログ `extension not found` | 発信先がダイヤルプランにない、context の誤り |
| 486 Busy / 480 Unavailable | 相手の状態 | 通話中、未登録 |
| 488 Not Acceptable Here | INVITE の SDP（m= 行、コーデック、a=fingerprint） | コーデック不一致（allow）、DTLS / ICE の設定（webrtc=yes の有無） |
| 200 OK の直後に BYE（終了理由「SDP/ICE 交渉失敗」） | 200 OK の SDP に a=ice-ufrag / a=candidate があるか | オファーに ICE 候補がない（TURN に届かない・relay のみ設定）ため、Asterisk が ICE なしで応答。TURN の URL・認証・到達性を確認（PoC の E2E 04 で再現） |

## 4. メディア（ICE / DTLS / RTP）

| 症状 | 確認 | よくある原因 |
|---|---|---|
| つながるが無音、8 秒後に「ICE 接続タイムアウト」 | 状態遷移の ICE の状態（checking → failed）。chrome://webrtc-internals の候補ペア | 候補が届かない: Chrome の mDNS 候補（xxx.local。マイク未許可時。PoC で確認）、Asterisk の候補がプライベート IP（external_media_address 未設定）、RTP ポートを FW / SG が遮断 |
| 片方向だけ聞こえる | 品質パネルの受信音量・受信パケット数、Asterisk の `rtp set debug on` で送受信の片側だけか | NAT 越しの片方向（strictrtp / rtp_symmetric / force_rport）、ミュート・保留状態のまま、相手のマイク |
| 数秒〜30秒で切れる | 切れるまでの秒数、BYE を送った側 | RTP タイムアウト（rtp_timeout）、セッションタイマー、ICE の consent freshness 失敗（経路が途中で変わった） |
| DTLS が完了しない | webrtc-internals の DTLS state、Asterisk の DTLS エラー | 証明書（dtls_auto_generate_cert / dtls_cert_file）、dtls_setup の不一致 |
| 社内ネットワークの利用者だけつながらない | relay 候補が使われているか（品質パネルの「経路」） | UDP が全面的に遮断 → TURN over TCP/TLS 443 が必要 |

## 5. 通話品質

| 指標（品質パネル） | 目安 | 悪いときに疑うこと |
|---|---|---|
| RTT | 150 ms 未満 | 地理的な距離、TURN の中継位置、VPN |
| ジッタ | 30 ms 未満 | Wi-Fi、回線の混雑、端末の CPU 負荷 |
| 損失率 | 1% 未満 | 回線品質、帯域不足（opus のビットレート） |
| 推定 MOS | 4.0 以上 | 上の3つのどれが原因かを見る |
| 経路 | host / srflx が望ましい | relay（TURN 経由）は遅延が増える。TURN を利用者の近くに置く |

## 6. 保留・転送

| 症状 | 確認 | よくある原因 |
|---|---|---|
| 保留しても相手に保留音が流れない | re-INVITE の SDP が a=sendonly か、Asterisk の moh 設定 | moh_suggest / musiconhold.conf の音源パス |
| 転送しても転送元が切れない | REFER → 202 → NOTIFY の流れ | 202 後に転送元から BYE するか（PoC は BYE する） |
| 転送先に着信しない | Asterisk ログで転送先のダイヤルプラン | 転送元 endpoint の context に転送先の番号がない、allow_transfer |

## 7. 大量発信

| 症状 | 確認 | よくある原因 |
|---|---|---|
| 結果がすべて「失敗」 | 試行ごとの切断理由コード（0 なら理由が伝わっていない） | 発信先側の切断より先に発信側の呼び出しタイムアウトが来ている、Local チャネルで理由が伝わらない |
| 発信は出ているのに結果が「イベント待ちタイムアウト」 | ARI のイベント WebSocket に StasisStart / ChannelDestroyed が届いているか | 同じ ARI アプリ名で別のプロセスが接続し、イベントを奪っている（PoC で発生）。アプリ名を一意にする |
| 同時発信数が上限まで上がらない | 「発信中」の数、CPS の設定 | CPS が低い、ARI の originate が失敗している（ARI のステータスコード） |
| 回線混雑（34）が増える | キャリア / PBX の同時通話数の上限 | 同時発信数・CPS を下げる、チャネル数の上限（maxcalls） |
