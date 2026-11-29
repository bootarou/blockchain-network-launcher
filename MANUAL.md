# Symbol Network Manager — ユーザーマニュアル

## 目次

1. [概要](#概要)
2. [システム要件](#システム要件)
3. [初回セットアップ](#初回セットアップ)
4. [画面の説明](#画面の説明)
   - [Dashboard（監視）](#dashboard)
   - [操作（Operations）](#操作operations)
   - [Join Network（ネットワーク参加）](#join-network)
   - [Configuration（設定）](#configuration)
   - [その他のページ（Share / 管理 / Explorer / Publish / Backup / Help）](#その他のページ)
5. [基本的な使い方](#基本的な使い方)
   - [カスタムネットワークに参加する](#カスタムネットワークに参加する)
   - [公式ネットワーク（mainnet / testnet）に参加する](#公式ネットワークmainnet--testnetに参加する)
   - [Seedファイルをインポートする](#seedファイルをインポートする)
   - [ノードを起動する](#ノードを起動する)
   - [ノードを停止・再起動する](#ノードを停止再起動する)
   - [証明書の有効期限を確認する](#証明書の有効期限を確認する)
   - [証明書を更新する](#証明書を更新する)
   - [バックアップ / リストア](docs/backup-restore.md) — 手順書（別ドキュメント）
6. [ボタンの説明](#ボタンの説明)
7. [リセット操作の違い](#リセット操作の違い)
8. [Docker Host Mode（ホストネットワークモード）](#docker-host-mode)
9. [nodeEqualityStrategy（ノード同一性判定）](#nodeequalitystrategy)
10. [セキュリティ（管理画面の認証）](#セキュリティ管理画面の認証)
11. [トラブルシューティング](#トラブルシューティング)
12. [技術仕様](#技術仕様)
13. [外部依存の管理](#外部依存の管理)

---

## 概要

Symbol Network Manager は、Symbol ブロックチェーンのカスタムネットワーク（プライベートネットワーク）の構築・参加、および公式ネットワーク（mainnet / testnet）へのノード参加を Web UI で行うツールです。

Docker-in-Docker（DinD）アーキテクチャを採用しており、`symbol-bootstrap` を内部で使用してノードの設定・起動・管理を自動化します。

---

## システム要件

| 項目 | 要件 |
|------|------|
| OS | Windows / macOS / Linux |
| Docker | Docker Desktop または Docker Engine |
| メモリ | 8GB 以上推奨 |
| ディスク | 20GB 以上の空き容量 |
| ポート | `5173`（Web UI）、`4000`（API / WebSocket）、`7900`（P2P）、`3000`（REST API） |

---

## 初回セットアップ

### 1. リポジトリを取得して環境設定ファイルを作成

```bash
git clone https://github.com/bootarou/blockchain-network-launcher.git
cd blockchain-network-launcher
cp .env.example .env   # 任意（デフォルトのままでも起動可能）
```

`.env` では以下を設定できます（詳細は[セキュリティ](#セキュリティ管理画面の認証)を参照）：

- `SYMBOL_TARGET_DIR` — ブロックチェーンデータの保存先
- `ADMIN_PASSWORD` — 設定するとログイン認証が有効化
- `BIND_ADDRESS` — デフォルト `127.0.0.1`（ローカルのみ）。LAN からアクセスする場合は `0.0.0.0`

### 2. Docker Compose で起動

```bash
docker compose up -d --build
```

### 3. Web UI にアクセス

ブラウザで `http://localhost:5173` を開きます。

> 💡 `ADMIN_PASSWORD` を設定している場合はログイン画面が表示されます。
> ポート `4000` はバックエンド API / WebSocket 用です。

### 4. 参加するネットワークの情報を準備

- ソースノードの REST API URL（例：`http://192.168.0.10:3000`）
- ネットワーク管理者から提供された **Seed ファイル**（推奨）
- 公式ネットワーク（mainnet / testnet）に参加する場合は Seed ファイル不要です

---

## 画面の説明

左側のサイドバーで画面を切り替えます。

| ページ | 内容 |
|--------|------|
| **Dashboard** | ノードの状態監視（ブロック高・ピア数・ハーベスト状態・証明書等） |
| **操作** (Operations) | 起動 / 停止 / リセット等の操作とターミナルログ |
| **Configuration** | ノードの詳細設定 |
| **Join Network** | 既存ネットワーク・公式ネットワークへの参加 |
| **Share** | Seed ファイルのダウンロード（他ノードの招待） |
| **管理** (Manage) | データ保存先の変更・アドレス表示・Docker イメージ管理 |
| **Explorer** | Symbol Explorer のビルド・起動・停止 |
| **Publish** | Cloudflare 連携によるネットワークのインターネット公開 |
| **Backup** | バックアップ / リストア（[手順書](docs/backup-restore.md)） |
| **Help** | ヘルプ・ドキュメント |

### Dashboard

ノードの状態を監視するメイン画面です。

- **ノード統計** — ブロック高・ファイナリティ高・ピア数・ハーベスト状態を表示
- **ネットワーク通貨** — 参加中ネットワークの通貨モザイク ID を表示
- **証明書の有効期限** — ノード / CA / REST 証明書の残り日数を表示・更新
- **ヘルスインジケーター** — ヘッダー右上でノードの死活を常時表示

### 操作（Operations）

ノードの操作を行う画面です。

- **操作ボタン** — Start / Stop / Health Check / Reset / 完全初期化
- **ターミナルログ** — リアルタイムで処理の進行状況を表示
- **設定のインポート/エクスポート** — YAML / JSON 形式で設定を保存・読み込み

### Join Network

既存のカスタムネットワークや公式ネットワーク（mainnet / testnet）に参加するための画面です。

1. **ソースノード URL** — 参加先ネットワークの REST API エンドポイントを入力（公式ネットワークは既知ノードを選択可能）
2. **ネットワーク情報取得** — URL を入力して「取得」ボタンを押すと、ネットワークの設定を自動取得
3. **Seed ファイルインポート** — ネットワーク管理者から受け取った nemesis seed ファイルをドラッグ＆ドロップ（カスタムネットワークのみ）
4. **設定に反映** — 取得した情報を Configuration に反映

### Configuration

ノードの詳細設定を行う画面です。Join Network から自動反映された値を確認・修正できます。

主な設定項目：
- **Preset** — ネットワーク種別（`testnet` / `mainnet` / `bootstrap`）
- **Assembly** — ノード構成（`dual` = Peer + API）
- **Password** — ネットワーク暗号化パスワード
- **Catapult Version** — サーバーバージョン（`v2` = gcc-1.0.3.6 / `1.0.3.7` / `v3` = gcc-1.0.3.9 / `v311` = gcc-1.0.3.11）。mainnet / testnet は 1.0.3.11（VRF のフォーク高を過ぎているため、1.0.3.9 のノードも自動で 1.0.3.11 に切り替わります）。**参加先と同じバージョンを選んでください。** 異なると状態計算が食い違い、ブロック同期が途中で止まります
- **Node Settings** — ノード名、ホスト、各種鍵の設定
- **インフレーション** — ブロック報酬のスケジュール。プリセット投入ボタンと `config-inflation.properties` の読み込みに対応
- **投票・ファイナリティ** — ファイナライズ設定。同じくプリセット投入と `config-finalization.properties` の読み込みに対応

> ⚠️ **インフレーションとファイナライズ設定は、参加先の REST API からは取得できません。** 参加先と食い違うと、差が影響する高さに到達した時点でブロック同期が止まります。詳細は [docs/join-config-sync-audit.md](docs/join-config-sync-audit.md) を参照してください。

> 💡 公式ネットワーク（mainnet / testnet）参加時は、ネットワーク側の設定は自動取得されるため、ノードローカルの設定項目のみが表示されます。

### その他のページ

- **Share** — 自ネットワークの Seed ファイルをダウンロードし、参加者に配布します
- **管理（Manage）** — ブロックチェーンデータの保存先変更、ノードアドレス・公開鍵の表示、Docker イメージのバックアップ管理
- **Explorer** — Symbol Explorer をビルドして起動し、自ネットワークのブロック・トランザクションを閲覧できます（デフォルトポート: `8090`）
- **Publish** — Cloudflare（API トークン・Zone ID・Account ID）を設定してノードをインターネットに公開します
- **Backup** — 設定のみ / フル（ブロックデータ含む）の 2 種類のバックアップ作成とリストア。詳細は [docs/backup-restore.md](docs/backup-restore.md) を参照

---

## 基本的な使い方

### カスタムネットワークに参加する

1. **「Join Network」ページ** を開く
2. ソースノードの URL を入力して **「取得」** をクリック
3. ネットワーク設定が自動取得される
4. **「設定に反映」** をクリック → Configuration ページに切り替わる

> 💡 取得結果に表示される**インフレーション設定の判定結果**を確認してください。「特定できませんでした」と出た場合は、Configuration の「インフレーション」と「投票・ファイナリティ」で参加先と同じ設定を選ぶか、参加先の設定ファイルを読み込んでから起動してください。

### 公式ネットワーク（mainnet / testnet）に参加する

1. **「Join Network」ページ** を開く
2. 既知ノード（mainnet / testnet）を選択、またはソースノードの URL を入力して **「取得」** をクリック
3. **「設定に反映」** をクリック → Configuration ページでノード名・ホスト等を設定
4. 操作ページで **Start**（設定は自動保存されます）

> 💡 公式ネットワークでは Seed ファイルのインポートは不要です。ブロック同期はネメシスブロックから始まるため、完了まで時間がかかります。

### Seed ファイルをインポートする

> ⚠️ **推奨：** カスタムネットワークでは、ネットワーク管理者から Seed ファイルを入手してインポートしてください。
> REST API からの nemesis ブロック再構築は一部のネットワークで動作しない場合があります。

1. **「Join Network」ページ** の Seed インポートエリアにファイルをドラッグ＆ドロップ
2. 必要なファイル：
   - `00001.dat`（nemesis ブロックデータ）— **必須**
   - `00001.stmt`（nemesis ブロックステートメント）
   - `hashes.dat`（ブロックハッシュ）
   - `proof.index.dat`（ファイナライゼーションインデックス）
   - `00001.proof`（ファイナライゼーション証明）
   - `proof.heights.dat`（証明の高さデータ）
3. インポート状態が表示される

### ノードを起動する

1. **「操作」ページ** を開く
2. **パスワード** を入力（Configuration で設定したもの）
3. **「Start」** ボタンをクリック
4. 以下の処理が自動実行される：
   - Step 1: 設定ファイル生成（`symbol-bootstrap config`）
   - Step 2: サーバーイメージのパッチ適用
   - Step 3: config-network.properties のパッチ
   - Step 4: docker-compose.yml 生成・ピア取得・証明書生成・nemesis seed インストール
   - Step 5: コンテナ起動（`docker-compose up -d`）
   - Step 6: ヘルスチェック待機
5. ターミナルログで進行状況を確認
6. ヘッダー右上の **ヘルスインジケーター** が緑になれば成功

### ノードを停止・再起動する

- **Stop** → **Start** で再起動（データは保持されたまま）
- 同期済みブロックデータから継続します

### 証明書の有効期限を確認する

Dashboard の **「ノード統計」** セクション下部に **「証明書の有効期限」** パネルが表示されます。

| 証明書 | 説明 | デフォルト有効期間 |
|--------|------|-------------------|
| **ノード証明書** | api-node の TLS 通信用 | 375 日（約 1 年） |
| **CA 証明書** | ノード証明書の署名用 | 7,300 日（約 20 年） |
| **REST ノード証明書** | REST gateway の TLS 通信用 | 375 日（約 1 年） |
| **REST CA 証明書** | REST 証明書の署名用 | 7,300 日（約 20 年） |

各証明書に **残り日数** と **プログレスバー** が表示されます。残り日数に応じて色が変わります：

- 🟢 **緑** — 残り 91 日以上（安全）
- 🟡 **黄** — 残り 31〜90 日（注意）
- 🔴 **赤** — 残り 30 日以内（要更新）

> ⚠️ **重要：** ノード証明書（デフォルト 375 日）は定期的な更新が必要です。期限切れになるとノード間通信および REST gateway との接続が停止します。

### 証明書を更新する

1. **ノードを停止する** — 操作ページで **「Stop」** をクリック
2. 証明書パネルの **「証明書を更新」** ボタンをクリック
3. **パスワード** を入力（ノード起動時と同じネットワーク暗号化パスワード）
4. 必要に応じて **「期限が近くなくても強制的に更新する」** にチェック
   - デフォルトでは残り 30 日以内でないと更新されません
   - 強制更新したい場合はチェックを入れてください
5. **「更新を実行」** をクリック
6. 処理が完了すると成功メッセージが表示される
7. **ノードを再起動する** — パスワードを入力して **「Start」** をクリック

> 💡 **ヒント：** 証明書の更新は以下の処理を自動で実行します：
> - `symbol-bootstrap renewCertificates` — ノード証明書の再生成
> - REST gateway 証明書の再生成 — api-node とは別の ID を維持
>
> CA 証明書のキーペアは保持されるため、ノードの公開鍵は変わりません。

---

## ボタンの説明

### 操作ページのボタン

| ボタン | 説明 |
|--------|------|
| **▶ Start** | ノードを起動（設定生成 → コンテナ起動 → ヘルスチェック） |
| **■ Stop** | ノードを停止（コンテナを停止するのみ、データは保持） |
| **♥ Health Check** | `symbol-bootstrap healthCheck` を実行 |
| **⟳ 設定を完全適用して起動** | 全設定ファイルを再生成してから起動（ブロックデータ・鍵・証明書は保持）。ピア情報も再取得される |
| **🗑 Reset** | ネットワークデータのみリセット（設定・証明書は保持） |
| **🗑 完全初期化** | 全設定・全データ・証明書を削除して初期状態に戻す |

> 💡 **通常の Start と「設定を完全適用して起動」の違い：**
> 通常の Start（Stop → Start）は高速な再起動モードで動作し、反映される設定は一部（friendlyName、host、roles 等）に限られます。
> Configuration で変更した設定が反映されない場合や、ソースノードの情報（ロール・鍵）が変わった場合は、**「設定を完全適用して起動」** を使用してください。`symbol-bootstrap config --upgrade` により全設定が再生成されます（データ・鍵は保持、所要時間は数分）。

### ヘッダーボタン

| ボタン | 説明 |
|--------|------|
| **Reset**（ヘッダー右上） | UI の設定値をデフォルトに戻す（サーバーには影響なし） |

---

## リセット操作の違い

| 操作 | 設定ファイル | ブロックデータ | 証明書・鍵 | Seed ファイル | 用途 |
|------|:---:|:---:|:---:|:---:|------|
| **Stop → Start** | ✅ 保持 | ✅ 保持 | ✅ 保持 | ✅ 保持 | 単純な再起動 |
| **Reset** | ✅ 保持 | ❌ 削除 | ✅ 保持 | ✅ 保持 | 同じネットワークに再同期 |
| **完全初期化** | ❌ 全削除 | ❌ 全削除 | ❌ 全削除 | ❌ 全削除 | 別のネットワークに切り替え |

---

## Docker Host Mode

### 概要

Docker Host Mode は、catapult コンテナ（`api-node-0`、`broker`）を Docker のホストネットワークモード（`network_mode: host`）で実行する機能です。

Configuration の **Nodes** タブにある **「Docker Host Mode」** トグルで ON/OFF を切り替えます。

### なぜ必要か

通常の Docker ブリッジネットワークでは、外部ピアからの接続が **DNAT（宛先アドレス変換）** を経由します。このため catapult が認識するピアの IP アドレスは、実際の送信元ではなく **Docker ブリッジのゲートウェイ IP**（例: `172.20.0.1`）に書き換えられます。

- **2台構成** → 外部ピアは1台だけなので問題にならない
- **3台以上** → 全外部ピアが同一 IP に見える → `nodeEqualityStrategy: host` の場合にピア識別が衝突

Host Mode ではコンテナがホスト OS のネットワーク名前空間を直接共有するため、DNAT が発生せず、ピアの実 IP アドレスがそのまま認識されます。

### プラットフォーム別の動作

| 環境 | Host Mode 動作 | LAN 接続 | 推奨 |
|------|:-:|:-:|------|
| **ネイティブ Linux Docker** | ✅ 正常 | ✅ ポート7900がLANに公開 | 3台以上で推奨 |
| **Docker Desktop（Windows）** | ⚠ VM内のみ | ❌ ポート7900がLANから到達不可 | **使用不可** |
| **Docker Desktop（macOS）** | ⚠ VM内のみ | ❌ ポート7900がLANから到達不可 | **使用不可** |

> ⚠️ **重要：Docker Desktop（Windows/Mac）では Docker Host Mode を使用しないでください。**
>
> Docker Desktop はコンテナを WSL2（Windows）または HyperKit/Virtualization.framework（Mac）の仮想マシン内で実行します。`network_mode: host` を設定すると、コンテナは VM 内のネットワーク名前空間を共有しますが、ホスト OS の LAN インターフェースには直接アクセスできません。
>
> 結果として、ポート 7900 は VM 内でのみリッスンされ、LAN 上の他のノードから接続できなくなります。
>
> Web UI では Docker Desktop 環境を自動検出し、Host Mode を ON にすると赤い警告バナーが表示されます。

### パッチ内容

Host Mode を有効にすると、Start 時に以下のパッチが自動適用されます：

| 対象 | 変更内容 |
|------|----------|
| `docker-compose.yml` — api-node-0 | `network_mode: host` 追加、`ports` / `networks` 削除 |
| `docker-compose.yml` — broker | `network_mode: host` 追加、`ports` / `networks` 削除 |
| `docker-compose.yml` — db | `ports: 127.0.0.1:27017:27017` 追加（ホストからMongoDB接続用） |
| `config-database.properties` | `databaseUri` → `mongodb://127.0.0.1:27017` |
| `rest.json` — apiNode.host | ブリッジネットワークのゲートウェイ IP に変更（rest-gateway → catapult の接続経路） |
| `config-node.properties` — localNetworks | Docker サブネットのプレフィックス追加をスキップ |

> 💡 rest-gateway はブリッジネットワーク上に残ります（Docker DNS で `db` コンテナに到達するため）。catapult へはブリッジゲートウェイ IP 経由で接続します。

### 切り替え手順

**有効化：**
1. Configuration → Nodes タブ → **Docker Host Mode** を ON
2. 操作ページ → **Stop** → **Start**（設定は Start 時に自動保存されます。Full Reset は不要）

**無効化：**
1. Configuration → Nodes タブ → **Docker Host Mode** を OFF
2. 操作ページ → **Stop** → **Start**

---

## nodeEqualityStrategy

### 概要

`nodeEqualityStrategy` は、catapult がネットワーク上のピアノードを「同一ノードかどうか」判定する方法を決める設定です。

Configuration の **Nodes** タブにあるプルダウンメニューで選択します。

### 選択肢

| 値 | 判定方法 | 説明 |
|----|----------|------|
| **`host`**（デフォルト） | IP アドレス | 同じ IP からの接続は同一ノードとみなす |
| **`public-key`** | 公開鍵 | ノードの公開鍵が一致すれば同一ノードとみなす |

### プラットフォーム別の推奨設定

| 構成 | Docker 環境 | 推奨設定 | 理由 |
|------|------------|----------|------|
| **2台** | Docker Desktop / Linux | `host`（デフォルト）でOK | 外部ピアは1台のみ、IP衝突なし |
| **3台以上** | Docker Desktop（Win/Mac） | **`public-key`** | DNAT で全外部ピアが同一IPに見えるため、IP判定では衝突する |
| **3台以上** | ネイティブ Linux + Host Mode | `host`（デフォルト）でOK | Host Mode なら DNAT なし、実IPが見える |

### 具体例：3台構成での DNAT 問題

```
Node A (192.168.0.31) ──┐
                        ├── Docker bridge (172.20.0.1) ── DNAT ── api-node-0 (172.20.0.x)
Node B (192.168.0.36) ──┘
```

Node C の catapult から見ると：
- Node A の接続元 IP → `172.20.0.1`
- Node B の接続元 IP → `172.20.0.1`

`nodeEqualityStrategy: host` の場合、Node A と Node B が同一ノードとみなされ、一方が切断される → 同期不安定。

`nodeEqualityStrategy: public-key` なら、IP が同じでも公開鍵が異なるため正しく2つの別ノードとして識別される。

### 設定変更の反映

この設定は `config-node.properties` に書き込まれます。変更後は **Stop → Start** で反映されます（Full Reset は不要）。

### まとめ早見表

| 台数 | OS | Docker Host Mode | nodeEqualityStrategy | 備考 |
|:----:|:---|:-:|:-:|------|
| 2台 | Windows/Mac | OFF | どちらでもOK | 最もシンプルな構成 |
| 2台 | Linux | OFF or ON | どちらでもOK | |
| 3台+ | Windows/Mac | **OFF**（使用不可） | **public-key** | DNAT対策として必須 |
| 3台+ | Linux | **ON**（推奨） | どちらでもOK | Host Mode で DNAT 回避 |

### OS・台数別の制約と推奨構成

```
┌─────────────────────────────────────────────────────────────────────┐
│                      Docker Desktop (Windows / Mac)                │
│                                                                    │
│  ┌──────────────────────────────────┐                              │
│  │   ホスト OS (Windows / macOS)    │                              │
│  │                                  │                              │
│  │   ┌──────────────────────────┐   │                              │
│  │   │  WSL2 / HyperKit VM     │   │   network_mode: host は      │
│  │   │                         │   │   VM 内のみ有効               │
│  │   │  ┌───────────────────┐  │   │                              │
│  │   │  │ api-node-0 :7900  │──┼───┼── ❌ LAN に到達不可          │
│  │   │  └───────────────────┘  │   │                              │
│  │   │                         │   │   ports: マッピング経由       │
│  │   │  ┌───────────────────┐  │   │   (ブリッジモード) なら       │
│  │   │  │ api-node-0 :7900  │──┼───┼── ✅ LAN に公開可能          │
│  │   │  └───────────────────┘  │   │                              │
│  │   └──────────────────────────┘   │                              │
│  └──────────────────────────────────┘                              │
│                                                                    │
│  結論: Docker Desktop では Host Mode OFF + ブリッジモードを使用    │
│        3台以上なら nodeEqualityStrategy: public-key で DNAT 回避   │
└─────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────┐
│                      ネイティブ Linux Docker                        │
│                                                                    │
│  ┌──────────────────────────────────────────┐                      │
│  │   Linux ホスト (VM なし・直接実行)       │                      │
│  │                                          │                      │
│  │   ┌───────────────────┐                  │                      │
│  │   │ api-node-0 :7900  │──────────────────┼── ✅ LAN に直接公開  │
│  │   └───────────────────┘                  │                      │
│  │   network_mode: host =                   │   DNAT なし          │
│  │   ホスト OS のネットワーク名前空間を共有 │   実 IP を保持       │
│  └──────────────────────────────────────────┘                      │
│                                                                    │
│  結論: Host Mode ON で最適なパフォーマンス                         │
│        台数制限なし、DNAT 問題なし、VM オーバーヘッドなし          │
└─────────────────────────────────────────────────────────────────────┘
```

#### 構成ごとの判断フローチャート

```
ノードは何台？
  │
  ├── 2台 ──────── OS は？
  │                  ├── Windows/Mac ── Host Mode OFF（デフォルトのまま）✅
  │                  └── Linux ──────── Host Mode OFF or ON どちらでもOK ✅
  │
  └── 3台以上 ──── OS は？
                     ├── Windows/Mac ── Host Mode OFF（使用不可）
                     │                  └── nodeEqualityStrategy: public-key に変更 ⚠
                     │
                     └── Linux ──────── Host Mode ON（推奨）✅
                                        └── nodeEqualityStrategy はどちらでもOK
```

#### 本番運用の推奨構成

| 項目 | 推奨 |
|------|------|
| **OS** | ネイティブ Linux（Ubuntu 22.04+ 等） |
| **Docker** | Docker Engine（Docker Desktop ではなく） |
| **Docker Host Mode** | ON |
| **nodeEqualityStrategy** | `host`（デフォルト） |
| **理由** | VM オーバーヘッドなし、DNAT なし、ポート直接公開 |

### ネットワーク構築の推奨手順

#### 1台目（ネメシスノード）= Linux で構築

ネットワークの最初のノード（ネメシスブロック生成者）は **ネイティブ Linux** で構築することを強く推奨します。

```
┌─────────────────────────────────────────────────────────────────┐
│  1台目: Linux ネメシスノード（ネットワーク管理者）              │
│                                                                 │
│  ├── Docker Host Mode: ON                                       │
│  ├── Assembly: dual（API + Peer）                               │
│  ├── Preset: bootstrap（ネメシスブロック生成）                  │
│  ├── インポータンス: 高（全通貨の初期配分を保持）              │
│  ├── 投票鍵: あり → ファイナリティブロック生成                  │
│  ├── ブロック生成（ハーベスティング）の主力                     │
│  └── 他ノード向けの Seed ファイル提供元                         │
│                                                                 │
│  役割: ネットワークの基盤として安定稼働                         │
└─────────────────────────────────────────────────────────────────┘
         │
         │ Seed ファイル配布 + P2P 接続 (7900)
         │
    ┌────┴────┐
    ▼         ▼
┌────────┐ ┌────────┐
│ 2台目  │ │ 3台目  │  ...  参加ノードは OS を問わない
│Win/Mac │ │ Linux  │
│ブリッジ│ │ Host   │
│ Mode   │ │ Mode   │
└────────┘ └────────┘
```

**Linux を1台目にする理由：**

| 理由 | 説明 |
|------|------|
| **Host Mode が使える** | ポート7900がLANに直接公開され、他ノードから確実に接続可能 |
| **DNAT 問題なし** | 3台以上に拡張する際も、ピアIPが正しく認識される |
| **VM オーバーヘッドなし** | Docker Desktop の WSL2/HyperKit を経由しないため高速・安定 |
| **Seed 提供元として安定** | 他ノードの Join Network で指定する REST API (`:3000`) が安定稼働 |
| **ファイナリティの要** | インポータンス + 投票鍵を持つノードが安定していることが最重要 |

#### 2台目以降 = OS 不問

Linux ネメシスノードが安定稼働していれば、2台目以降は **Windows / macOS / Linux** のいずれでも参加可能です。

| 手順 | 操作 |
|------|------|
| 1 | Join Network タブ → ソースノード URL に Linux ノードの REST API を入力 |
| 2 | Seed ファイルをインポート（Linux ノードの管理者から受領） |
| 3 | 設定に反映 → Start（設定は自動保存） |
| 4 | 自動的にブロック同期 + ファイナリティ同期が開始 |

> 💡 参加ノードにインポータンスや投票鍵がなくても、ブロック同期・ファイナリティ同期（proof の受信・検証）は正常に動作します。

---

## セキュリティ（管理画面の認証）

### 概要

Symbol Network Manager の管理画面（Web UI: ポート 5173 / API: ポート 4000）は、デフォルトでは **認証なし** で動作します。ローカル環境での利用を前提としていますが、VPS やクラウド上で運用する場合は **管理パスワードによるログイン認証** を有効にすることを強く推奨します。

### なぜ必要か

管理画面からはノードの停止・初期化・設定変更など、すべての操作が実行できます。管理ポート（4000, 5173）がインターネットに公開された状態で認証がない場合、第三者にノードを停止・破壊される危険があります。

| リスク | 影響 |
|--------|------|
| ノードの停止・初期化 | 運用中のノードが破壊される |
| 設定の書き換え | 不正な設定でノードが起動不能になる |
| Seed ファイルの差し替え | 別ネットワークへの接続を強制される |
| アドレス情報の閲覧 | 公開鍵・アカウント情報が漏洩する |

### 認証の有効化

`.env` ファイルに `ADMIN_PASSWORD` を設定するだけで認証が有効になります。

```bash
# .env ファイル（プロジェクトルートに作成）
ADMIN_PASSWORD=your-strong-password-here
```

設定後、コンテナを再作成します：

```bash
docker compose up -d
```

> ⚠️ **重要：** パスワードは十分に強力なものを設定してください。ログイン試行は **1 IP あたり 15 分間に 5 回** に制限されていますが、短すぎるパスワードは依然として危険です。

### 認証の無効化

`ADMIN_PASSWORD` を空にするか `.env` から削除すると、認証なしの動作に戻ります（後方互換）。

```bash
# 認証を無効にする場合
ADMIN_PASSWORD=
```

### 動作の仕組み

```
┌─────────────────────────────────────────────────────────┐
│  ADMIN_PASSWORD 未設定（デフォルト）                     │
│                                                         │
│  ブラウザ ──→ /api/* ──→ そのまま実行（認証なし）       │
└─────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────┐
│  ADMIN_PASSWORD 設定時                                  │
│                                                         │
│  ブラウザ ──→ ログイン画面 ──→ パスワード入力           │
│          ──→ トークン発行 ──→ /api/*（トークン必須）   │
│                              （トークンなし → 401）     │
└─────────────────────────────────────────────────────────┘
```

- ログイン成功時にトークンが発行され、以降のすべての API リクエストに自動付与されます
- トークンの有効期限は **1 時間** です。期限切れ時は自動的にログイン画面に戻ります
- トークンは **セッションストレージ** に保存されるため、ブラウザタブを閉じると自動的にログアウトします
- WebSocket（ログ・ヘルス監視）もトークンで保護されています
- ログイン試行は **1 IP あたり 15 分間に 5 回** に制限されています（ブルートフォース対策）
- ヘッダー右上に **ログアウトボタン** が表示されます

### ポートバインドの制限

デフォルトでは、管理ポート（4000, 5173）は **localhost のみ** にバインドされています。`.env` の `BIND_ADDRESS` で制御できます：

```bash
# デフォルト（VPS 推奨）：localhost のみ
# BIND_ADDRESS は未設定または 127.0.0.1

# LAN 内の他の PC からアクセスする場合：
BIND_ADDRESS=0.0.0.0
```

| 設定値 | 動作 | 用途 |
|--------|------|------|
| 未設定 / `127.0.0.1` | ローカルのみ | VPS（SSH トンネル経由でアクセス） |
| `0.0.0.0` | 全インターフェースに公開 | ローカル LAN で他 PC からアクセス |

> ⚠️ `BIND_ADDRESS=0.0.0.0` を使う場合は必ず `ADMIN_PASSWORD` を設定してください。

設定変更後はコンテナを再作成します：

```bash
docker compose up -d
```

VPS でリモートからアクセスする場合は、`BIND_ADDRESS` を変更せず **SSH トンネル** を使用してください：

```bash
# ローカル PC から VPS の管理画面にアクセス
ssh -L 5173:localhost:5173 user@your-vps-ip
# ブラウザで http://localhost:5173 を開く
```

> 💡 API（ポート 4000）は Web UI（5173）経由でプロキシされるため、トンネルは 5173 だけで動作します。

### VPS 運用時の推奨設定

| 対策 | 設定方法 | 効果 |
|------|----------|------|
| **管理パスワード** | `.env` に `ADMIN_PASSWORD` を設定 | 不正操作の防止 |
| **localhost バインド**（デフォルト） | `BIND_ADDRESS` 未設定 | 外部から管理画面に直接アクセス不可 |
| **SSH トンネル** | `ssh -L 5173:localhost:5173 user@vps` | 暗号化されたリモートアクセス |
| **ファイアウォール** | `ufw deny 4000/tcp`、`ufw deny 5173/tcp` | 管理ポートの追加ブロック |

> 💡 **推奨：** VPS 運用では **管理パスワード + localhost バインド + SSH トンネル** の3つを組み合わせてください。これにより、仮にポート設定を変更しても認証が最後の防御線として機能します。

### 外部公開が必要な場合

LAN 内の他の PC からアクセスしたい場合は、`.env` で `BIND_ADDRESS` を設定し、`ADMIN_PASSWORD` を必ず設定してください：

```bash
# .env
ADMIN_PASSWORD=your-strong-password-here
BIND_ADDRESS=0.0.0.0
```

```bash
docker compose up -d
```

> ⚠️ **Windows + WSL2 環境の場合、`BIND_ADDRESS` の設定だけでは LAN からアクセスできません。** WSL2 は NAT 配下で動作するため、mirrored モードへの切り替えまたはポート転送が追加で必要です。手順は [docs/wsl-lan-setup.md](docs/wsl-lan-setup.md) を参照してください。

---

## トラブルシューティング

### apiNode が「down」のまま

**原因：** REST gateway と api-node 間の TLS 接続に問題がある可能性があります。

**対処法：**
1. ターミナルログで `connecting to api-node-0:7900` が繰り返されていないか確認
2. `完全初期化` → `Start` でやり直す
3. それでも解決しない場合は Docker コンテナのログを確認：
   ```
   docker exec symbol-manager bash -c "cd /opt/symbol-target/docker && docker compose logs rest-gateway"
   ```

### Segmentation fault (exit code 139)

**原因：** proof.index.dat のフォーマット不正が主な原因です。

**対処法：** `完全初期化` → Seed ファイルを再インポート → `Start` でやり直してください。本アプリの最新版では proof.index.dat を正しい 48 バイト形式で自動生成するため、通常発生しません。

### Failure_Chain_Block_Unknown_Signer

**原因：** nemesis ブロックのトランザクションが正しく処理されず、アカウントステートキャッシュにハーベスティング鍵が登録されていません。

**対処法：**
1. `完全初期化` でクリーン状態に戻す
2. 正しい Seed ファイルをインポートし直す
3. `Start` で再起動

### 証明書の更新に失敗する

**考えられる原因：**
- ノードが起動中（停止が必要）
- パスワードが間違っている
- 証明書ファイルが存在しない（一度もノードを起動していない）

**対処法：**
1. 必ず **Stop** でノードを停止してから更新を実行
2. ノード起動時と同じパスワードを使用しているか確認
3. ターミナルログでエラーの詳細を確認
4. 解決しない場合は `完全初期化` → `Start` でやり直す（証明書は再生成されます）

### ブロック同期が進まない

**考えられる原因：**
- ソースノードがダウンしている
- ファイアウォールでポート 7900 がブロックされている
- Catapult バージョンのミスマッチ

**確認方法：**
1. ソースノードの REST API にアクセスできるか確認
2. ターミナルログで `connection attempt ... completed with Accepted` が出ているか確認
3. ソースノードと同じ Catapult バージョンを使用しているか確認

### ブロック同期が毎回同じ高さで止まる

**症状：** 起動し直しても必ず同じ高さで停止する。ログに `importance_block_mismatch` などの検証エラーが出る。

**考えられる原因：**
- **インフレーション設定が参加先と違う**（もっとも多い）
- ファイナライズ設定が参加先と違う
- Catapult バージョンが参加先と違う

いずれも `/network/properties` からは取得できない項目のため、設定が食い違っていても起動時には気付けません。報酬が発生する高さなど、**差が実際に影響する高さに到達して初めて停止**します。

**確認方法：**

1. 参加ノードのログでエラーを確認

   ```bash
   docker logs api-node-0 2>&1 | grep -iE "Failure_|importance|state hash" | tail -20
   ```

2. 参加先と自ノードの `/node/info` で `version` が一致しているか確認
3. 参加先の任意の高さの報酬額を確認（`0x5143` がインフレーション receipt）

   ```bash
   curl -s "http://<参加先>:3000/statements/transaction?height=<高さ>&pageSize=50"
   ```

**対処：**

1. Configuration の「インフレーション」「投票・ファイナリティ」で、参加先と同じプリセットを選ぶ（または参加先の `config-inflation.properties` / `config-finalization.properties` を読み込む）
2. Catapult Version を参加先に合わせる
3. **「設定を完全適用して起動」** で再起動（通常の Start では設定ファイルが再生成されないため反映されません）

> ⚠️ **停止した高さ＝原因のブロックではありません。** ブロック同期は 360 ブロック単位のバッチで行われ、バッチ内の 1 ブロックでも検証に失敗すると**バッチ全体が破棄**されます。そのため停止するのは直前のバッチ境界（`1 + 360 × n` = 361, 721, …, 5401, 5761 …）です。実例では 5401 で停止し、実際に弾かれていたのは 5760 のブロックでした。停止高さをそのまま原因ブロックと解釈すると原因究明が大きく遠回りになります。

詳しい背景と、REST から取得できない設定の一覧は [docs/join-config-sync-audit.md](docs/join-config-sync-audit.md) にまとめています。

### ファイナライズ高が進まない（ブロック同期は正常）

**原因 1: ピアの Voting ロールが認識されていない**

ファイナライズ情報のプル接続は、**Voting ロールを広告しているピア**にのみ張られます。以下を確認してください：

1. 投票ノード（ネメシスノード等）の `/node/info` で `"roles": 7`（Peer + Api + Voting）になっているか
   - `3` のままの場合、投票ノード側で Stop → Start して設定を再反映
2. 参加ノードの `peers-p2p.json` のピア定義に `Voting` が含まれているか
   - 含まれていない場合、参加ノード側で **「設定を完全適用して起動」** を実行するとソースノードからピア情報が再取得されます

参加ノードのログに以下の警告が繰り返し出ている場合はこの問題です：

```
no packet io available for operation 'pull finalization proof task'
```

**原因 2: エポック途中参加による待機（仕様）**

エポークの途中でネットワークに参加したノードは、**現在のエポックが完了するまでファイナライズが進みません**（catapult の仕様）。投票メッセージの追従は直近ラウンドしかできず、完了済みエポックの proof プルはエポック境界でのみ発生するためです。

- 待ち時間の目安: `votingSetGrouping × blockGenerationTargetTime`（例: 720 × 15 秒 = 最大約 3 時間）
- エポック境界に達すると自動的に追いつき、以降はリアルタイムに追従します
- ブロック高が正常に同期していれば異常ではありません

### コンテナが起動しない

**対処法：**
1. Docker Desktop が起動しているか確認
2. ディスク容量に余裕があるか確認
3. ターミナルログでエラーメッセージを確認
4. `完全初期化` → `Start` でやり直す



### Mac で Web UI にアクセスできない

**対処法：**

現在のバージョンでは、ポートはデフォルトで `127.0.0.1`（localhost のみ）にバインドされ、Vite も全インターフェースでリッスンするよう設定済みのため、通常は対処不要です。

それでもアクセスできない場合：

1. `docker compose ps` でコンテナが起動しているか確認
2. `http://localhost:5173` （`127.0.0.1` ではなくホスト名 `localhost`）でアクセスしているか確認
3. 他の PC からアクセスする場合は `.env` に `BIND_ADDRESS=0.0.0.0` を設定し、`docker compose up -d` でコンテナを再作成する（`ADMIN_PASSWORD` の設定を推奨）


---

## 技術仕様

### アーキテクチャ

```
┌──────────────────────────────────────────────────┐
│  Host (Windows/macOS/Linux)                      │
│                                                  │
│  ┌────────────────────────────────────────────┐  │
│  │  symbol-manager (Docker Container)         │  │
│  │  ┌──────────┐  ┌───────────┐               │  │
│  │  │ Frontend │  │  Backend  │               │  │
│  │  │ React    │  │  Express  │  port 4000    │  │
│  │  │ Vite     │  │  Node.js  │               │  │
│  │  └──────────┘  └─────┬─────┘               │  │
│  │                      │ docker.sock          │  │
│  │  ┌───────────────────┴──────────────────┐  │  │
│  │  │  V2 Containers (Docker-in-Docker)    │  │  │
│  │  │  ┌───────────┐  ┌───────────────┐   │  │  │
│  │  │  │ api-node-0│  │ rest-gateway  │   │  │  │
│  │  │  │ :7900     │  │ :3000         │   │  │  │
│  │  │  ├───────────┤  └───────────────┘   │  │  │
│  │  │  │  broker   │  ┌───────────────┐   │  │  │
│  │  │  └───────────┘  │  MongoDB (db) │   │  │  │
│  │  │                 └───────────────┘   │  │  │
│  │  └─────────────────────────────────────┘  │  │
│  └────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────┘
```

### 使用技術

| レイヤー | 技術 |
|----------|------|
| Frontend | React 19 + Vite + Tailwind CSS v4 + TypeScript |
| Backend | Node.js + Express 5 + WebSocket |
| Bootstrap | symbol-bootstrap 1.1.10（[bootarou/symbol-bootstrap](https://github.com/bootarou/symbol-bootstrap)） |
| Server V2 | symbolplatform/symbol-server:gcc-1.0.3.6 |
| Server V3 | symbolplatform/symbol-server:gcc-1.0.3.9 |
| Server 1.0.3.11 | symbolplatform/symbol-server:gcc-1.0.3.11 |
| REST | symbolplatform/symbol-rest:2.5.2（V2 は 2.4.2） |
| Database | MongoDB 5.0.15 |
| Container | Docker-in-Docker (DinD) |

### ポート一覧

| ポート | 用途 |
|--------|------|
| 5173 | Symbol Network Manager Web UI（`BIND_ADDRESS` にバインド、デフォルト: ローカルのみ） |
| 4000 | Symbol Network Manager API / WebSocket（同上） |
| 7900 | Symbol P2P ノード通信 |
| 3000 | Symbol REST API |
| 8090 | Symbol Explorer（Explorer 起動時のデフォルト、変更可） |
| 27017 | MongoDB（内部のみ） |
| 7902 | ZeroMQ（内部のみ） |

### ディレクトリ構造（コンテナ内）

```
/opt/symbol-target/          ← symbol-bootstrap のターゲットディレクトリ
├── docker/
│   ├── docker-compose.yml   ← V2 コンテナ定義
│   ├── mongo/               ← MongoDB 初期化スクリプト
│   └── server/              ← start.sh 等
├── nodes/
│   └── api-node-0/
│       ├── server-config/   ← サーバー設定
│       ├── broker-config/   ← ブローカー設定
│       ├── cert/            ← TLS 証明書
│       ├── data/            ← ブロックチェーンデータ
│       ├── seed/            ← nemesis seed
│       └── logs/            ← ログファイル
├── gateways/
│   └── rest-gateway/        ← REST gateway 設定・証明書
└── databases/
    └── db/                  ← MongoDB データ
```

---

## 外部依存の管理

本ツールは以下の外部リソースに依存しています。元リポジトリ（`fbsobreira/symbol-bootstrap`）が削除された教訓を踏まえ、重要な依存は自前のリポジトリにフォーク/ミラーリングしています。

### GitHubリポジトリ

| 依存 | 元リポジトリ | フォーク先（バックアップ） | 用途 |
|------|-------------|--------------------------|------|
| symbol-bootstrap | ~~fbsobreira/symbol-bootstrap~~（削除済み） | [bootarou/symbol-bootstrap](https://github.com/bootarou/symbol-bootstrap) | ノード構築・管理ツール |
| Symbol Explorer | [symbol/explorer](https://github.com/symbol/explorer) | [bootarou/explorer-smd](https://github.com/bootarou/explorer-smd) | ブロックチェーンエクスプローラー |

### Dockerイメージ

| イメージ | Docker Hub | 対策 |
|----------|-----------|------|
| symbolplatform/symbol-server | [Docker Hub](https://hub.docker.com/r/symbolplatform/symbol-server) | ImageManager でローカルバックアップ推奨 |
| symbolplatform/symbol-rest | [Docker Hub](https://hub.docker.com/r/symbolplatform/symbol-rest) | ImageManager でローカルバックアップ推奨 |
| mongo:5.0.15 | [Docker Hub](https://hub.docker.com/_/mongo) | Docker公式（低リスク） |

### カスタムリポジトリの利用

`Dockerfile` の `SYMBOL_BOOTSTRAP_REPO` ビルド引数でインストール元を変更できます：

```bash
# デフォルト（bootarou/symbol-bootstrap）
docker compose build

# 別のリポジトリを指定
docker compose build --build-arg SYMBOL_BOOTSTRAP_REPO=https://github.com/<your-org>/symbol-bootstrap.git
```

---

## ライセンス

本ツールは Symbol ブロックチェーンの開発・検証を支援する目的で作成されたものです。
