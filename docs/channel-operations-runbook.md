# チャンネル公開の鮮度と停止運用

ローカルリハーサル用の案。Stable は、承認して配信した Floorp の完全な SHA と固定 Runtime から追跡する。共有 Pages へは U0.7 のキューを通し、作業中の fence から正確な Updates commit と deployment ID を引き継ぐ。

## 判定に渡す情報

- `asOfMs` と観測時刻は UTC の epoch milliseconds。チャンネル、U0.7a 状態と revision、共有 Pages の origin と配信先 ID、有効な deployment ID および正確な Updates commit を同じ観測にまとめる。
- upstream の照合は公開済み世代の Floorp／Runtime SHA に結び付ける。固定 pin と対象 train の最新採用可能 SHA、および pin に含まれない採用可能な変更のうち最古の時刻を記録する。head が進んでも最古の未反映時刻を保持する。
- heartbeat には送信時に照合したチャンネル、状態 revision、その時点で有効な正確な配信を含める。通常／緊急の待機候補にはキュー上の request ID、優先度、投入時刻、世代、正確な Floorp SHA を記録する。
- 公開観測は U0.7b 検証器のレポートと digest に検証時刻を添える。直列化された後続の通知・Flasco・旧版 feed の配信でも、公開済み世代とチャンネルの XML 集合が一致していれば確認できる。hold 中は全対象 endpoint が offer を返さない検証結果を使う。
- `lastHold` と `resume` は監査記録から読み取る項目。hold の記録には incident ID、状態 revision、証跡 digest、発効時刻、配信を残す。再開記録には、その hold、承認者と承認時刻、承認証跡 digest、対象の完全な Floorp SHA と状態 revision、公開検証結果を含める。

判定前に、運用責任者が対象 origin と配信先 ID、下の全閾値、役割ごとの actor ID と連絡先を設定する。観測の取得元・承認記録・検証結果の認証は、運用側で行う。

| 閾値 | 超過時の担当と記録 |
| --- | --- |
| `upstreamLag` と `upstreamObservation` | upstream 同期担当が最古の未反映変更、対象 Runtime pin、対象採用 SHA、遅延時間を記録する。観測の欠落・時刻不整合では取得元を確認する。 |
| `heartbeat` | Updates 当番が最後の heartbeat の revision、共有キューの fence、実行中または結果不明の deployment を照合する。 |
| `normalQueue` | リリース当番が request ID、依存工程、待ち時間と次に確認する時刻を記録する。 |
| `emergencyQueue` | 緊急当番が request ID、影響、現在の fence の持ち主、次に連絡する担当を記録する。 |
| `publicVerification` | 配信当番が共有 Pages の正確な commit と deployment ID を照合してから、対象 XML と参照 MAR を再検証する。 |

## 手順

1. 認証済みの観測を JSON にまとめ、ローカルで次のコマンドを実行する。標準出力に状態、世代を識別できる deployment、検知項目、担当、連絡先が出る。終了コード `0` は `healthy` または確認済みの `held`、`2` は `attention`、`1` は入力または実行エラーを示す。

   ```sh
   deno run --allow-read=observation.json scripts/check-channel-operations.ts observation.json
   ```

2. 閾値超過または証跡不整合があれば、該当担当が release log に観測時刻、チャンネル、世代、完全な Floorp／Runtime／Updates SHA、deployment ID、request ID または incident ID、根拠となる証跡を記録する。担当と連絡先は判定結果の値を使う。緊急候補は承認済みの緊急経路で扱い、進行中の共有 deploy がある場合は fence の担当と先に照合する。
3. hold が必要なら、停止を承認できる担当が対象チャンネルと理由を記録し、U0.7 の調停で hold を確定する。進行中の試行や結果不明の試行は、正確な commit と deployment ID で先に照合する。hold の配信後は対象 endpoint すべての no-offer と他チャンネルの保持を確認する。観測不足が続く場合は hold の記録と公開側の不一致を配信当番へ引き継ぐ。
4. 再開は承認済みの完全 SHA から新しい世代を準備し、署名、QA、共有キュー、公開確認を通す。承認された再開担当が元の hold と対象 release を結ぶ。承認後の公開検証結果が U0.7a の新しい公開世代、正確な Updates commit、deployment ID、endpoint set digest と一致したときに `resumeStatus: verified` を記録する。観測が揃うまで当番間で `resume-unverified` を追跡する。

## リハーサル

通常の公開を起点に、古い upstream pin、届かない heartbeat、通常と緊急の待機時間超過、公開済み hold、誤った deployment ID での再開、照合済みの再開を fixture で順に確認する。各結果について、拾った兆候、渡す担当、根拠、解消後の状態を release log の演習欄に残す。実際の運用閾値、当番と連絡先、監視の定期実行、hold と再開の権限は本番接続前に承認する。

## Daylight・Starlight の通常配布候補

対象は配布判断のみ。Stable の同期、署名、更新器、配布周期は変更しない。
前回の配布成功日を UTC で記録し、失敗、再試行、開発ビルドでは起算日を動かさない。

- Daylight は前回から14日以上。Firefox Beta の同一メジャー内の Beta 番号・パッチ差分だけでは Runtime pin を進めず、配布も見送る。新メジャーへの追従は firefox-major、独自の変更は daylight-change として差分を確認する。単に期日が来ても配布しない。
- Starlight は翌月の同日以降（同日がなければ月末）。FeatureHost の検証対象と受け入れ結果が揃った場合だけ featurehost-ready を指定する。未準備ならその月は見送る。

### セキュリティ修正と署名枠の優先順位

1. Stable のセキュリティ修正は必須。既存の緊急経路で最優先に処理し、下記の判定や実験版の完了を待たない。緊急対応中は両実験版に `--stable-emergency` を指定し、新規署名を保留する。
2. Daylight はベストエフォート。セキュリティ修正だけを目的とする候補は `--change security` で重大度と影響を個別に判断し、必要なら隔週を待たず緊急審査に回す。
3. Starlight は原則として次回の FeatureHost 更新に同梱する。`--change security` 単独で臨時配布しない。通常候補に修正を同梱した場合は検証結果を記録し、通常の変更区分で再判定する。

重大な脆弱性の悪用が確認され、対象版に修正を提供できない場合は、通常候補の有無にかかわらず `--exploited-unpatched` を併用する。対象チャネルの新規配布を保留し、配信当番が既存配布の停止と利用警告を直ちに検討する。署名枠の回復を待たずに対応し、対象版、警告先、判断、修正確認と再開証跡を記録する。判定ツールは警告の送信や公開停止を実行しない。

### Windows 署名の事前判定

Windows の署名依頼前に組織の Quotas で最新の残量と期限を確認する。
Stable の残期間の通常リリース、再試行、緊急修正に必要な容量と署名数を予約し、未計上の依頼分も差し引く。
Starlight ではさらに Daylight の次回1回分を確保する。既定は298 MB・24署名で、必要に応じて `--daylight-mb` と `--daylight-signatures` で予約量を上書きする。容量・署名数のいずれが不足しても Starlight、次に Daylight を見送る。判定は予約を永続化しないため、並行依頼に同じ残量を使い回さず、各依頼の直前に再確認する。
残量は切り捨て、見積もりは切り上げる（1 MB = 1,000,000 bytes）。
次は架空の値を使った判定例。初回だけ --last の代わりに --first を使う。

```sh
python3 scripts/preview_cadence.py daylight 2026-12-15 --last 2026-12-01 \
  --change daylight-change --remaining-mb 30000 --remaining-signatures 40000 \
  --reserve-mb 20000 --reserve-signatures 2000
```

既定の298 MB・24署名は Stable 12.21.5 の Windows x64 成果物からの概算。
実際の候補に応じて --size-mb と --signatures を指定し、初回署名後は管理画面の増分と照合する。
hold（終了値1）や入力エラーでは進めない。review（終了値0）は審査候補に限る。
このツールは申告した差分と残量を使うオフライン判定で、配布停止、出所確認、実機検証を代替しない。
正式署名と初回配信はそれぞれ直前に責任者へ確認する。

## Daylight と Stable の配信元

両製品は Floorp-Projects/Floorp の Releases と Floorp-Updates の main を共有する。
Daylight は専用タグの Pre-release とし、Latest は Stable に保持する。
更新先は https://updates.floorp.app/browser/daylight/{OS}/{arch}/update.xml とし、
既存の browser/stable 以下と browser/latest.json は変更しない。
qualification-daylight は試験専用で、製品の参照先には使わない。

check-daylight-main.yml は専用の読み取り専用ジョブ。main の固定コミットから一時的な
Git ツリーを作り、初回の更新なし XML 5件以外の全エントリが一致することを確認する。
ローカルでは python3 -B scripts/daylight_main.py リポジトリのパス mainの完全なSHA で実行する。
既に更新が提供されていれば初期化を拒否する。署名、push、公開権限は持たない。

本番切替前に、Daylight の書き込み経路を Stable の起動条件・署名権限から分離する。
main への反映は全 writer で直列化し、親 SHA が変われば再計画する。Stable の緊急対応を優先する。
upload-cfp.yml は main 全体を Pages に配信するため、反映前に既存の配信と競合しないことを確認し、
反映後は deployment ID と対象 SHA を照合して Stable の公開バイトも確認する。
この予行演習のみでは本番への反映を許可しない。
