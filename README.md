# BNL Post-Quantum Network Manager

**ポスト量子暗号（PQC）版 catapult** のカスタムネットワーク（プライベートネットワーク）を Web UI で構築・管理するブロックチェーン-ネットワーク-ランチャー(BNL)です。

> ⚠️ **免責事項**: 本プロジェクトは Symbol/catapult の**非公式・実験的なポスト量子フォーク**を扱うツールです。公式 Symbol / NEM プロジェクトとは一切関係がなく、**公開 Symbol ネットワーク（mainnet / testnet）への参加はできません**（ワイヤフォーマット非互換）。
>
> **Disclaimer**: This tool manages an **unofficial, experimental post-quantum fork** of Symbol/catapult. Unaffiliated with official Symbol/NEM; it **cannot join public Symbol networks** (wire-incompatible).

![PQC](https://img.shields.io/badge/PQC-ML--DSA--44%20%2F%20ML--KEM--768%20%2F%20iVRF-blueviolet)
![Catapult](https://img.shields.io/badge/BNL%20Catapult-1.0.3.9--bnl-blue)
![Bootstrap](https://img.shields.io/badge/symbol--bootstrap-pqc--bootstrap-green)
![Docker](https://img.shields.io/badge/Docker-required-blue)
![License](https://img.shields.io/badge/license-ISC-lightgrey)

## 概要

Docker コンテナ 1 つを起動するだけで、PQC catapult ノードの設定・起動・停止・監視がすべてブラウザから操作できます。

**暗号構成**（詳細は [PQC-SUMMARY](https://github.com/bootarou/bnl-catapult-pqc/blob/feat-VRF/votiong/PQC-SUMMARY.md)）:

| 用途 | アルゴリズム |
|---|---|
| アカウント署名（Tx / ブロック） | ML-DSA-44 (FIPS 204)。公開鍵 1312 B / 署名 2420 B / 秘密鍵は 32 B seed |
| ブロック抽選 VRF | iVRF（SHA3-256 Merkle 木、ハッシュベース） |
| ファイナリティ投票 | ML-DSA-44（BM ツリー温存） |
| 鍵交換・TLS | ML-KEM-768 (FIPS 203) / ML-DSA-44 証明書 |

> ℹ️ 本 README は `feat-PQC-custom-catapult` と `feat-empty-block-policy` の共通です。`feat-empty-block-policy` では、これに加えて空ブロック抑制ポリシー（`emptyBlockPolicy`）を使えます（catapult イメージ `nftdrive/bnl-catapult-server-pqc:1.0.3.9-bnl-ebp`。private / data chain の既定は `heartbeat`、86400 秒間隔）。

- 🖥️ **Web UI** — React + Tailwind CSS によるモダンなダッシュボード
- 🔧 **ノード管理** — 起動 / 停止 / 再起動 / フルリセットをワンクリック
- 🌐 **ネットワーク参加** — Seed ファイルのインポートまたはノード URL 指定で既存の PQC カスタムネットワークへ参加（公式 mainnet / testnet は非対応）
- 📊 **リアルタイム監視** — ブロック高・ファイナリティ高・ピア数・ハーベスト状態・ネットワーク通貨を表示
- 📜 **ターミナルログ** — Docker コンテナログを WebSocket でリアルタイム表示
- 🔑 **アドレス管理** — ノードのアドレス・公開鍵をワンクリックでコピー
- 💾 **バックアップ / リストア** — 設定のみ / フル（ブロックデータ含む）の 2 種類の zip バックアップに対応
- 🔍 **Explorer** — PQC 対応 Explorer（iVRF proof 表示）をビルド・起動して自ネットワークのブロックを閲覧
- ☁️ **ネットワーク公開** — Cloudflare 連携でノードをインターネットに公開
- 🔒 **ログイン認証** — `ADMIN_PASSWORD` を設定するとパスワード保護を有効化
- 🌍 **多言語対応** — 日本語 / English 切り替え
- 🌙 **ダーク / ライトテーマ** — 好みに応じて切り替え

## スクリーンショット

最新 UI のイメージです。

![BNL Post-Quantum Network Manager UI](docs/screenshots/001.png)

## アーキテクチャ

```
┌─────────────────────────────────────────────────────┐
│  symbol-manager コンテナ（PQC edition）             │
│                                                     │
│  ┌─────────────┐      ┌──────────────────┐         │
│  │  Frontend    │      │  Backend         │         │
│  │  React       │◄────►│  Express + WS    │         │
│  │  Vite :5173  │      │  :4000           │         │
│  └─────────────┘      └──────┬───────────┘         │
│                              │ docker.sock          │
└──────────────────────────────┼──────────────────────┘
                               ▼
                  ┌────────────────────────┐
                  │  symbol-bootstrap(PQC) │
                  │  (sibling containers)  │
                  │                        │
                  │  api-node-0  :7900     │
                  │  rest-gateway :3000    │
                  │  broker               │
                  │  db (MongoDB)         │
                  └────────────────────────┘
```

## 必要環境

| 要件 | バージョン |
|------|-----------|
| **Docker** | 20.10 以上 |
| **Docker Compose** | v2 以上 |
| **OS** | Windows / macOS / Linux |
| **メモリ** | 8 GB 以上推奨 |
| **ディスク** | 20 GB 以上の空き容量 |

> 💡 **推奨**: ネイティブ Linux + Docker Engine（Docker Desktop 不要）

## 実験版 RC1 のインストール（Windows / WSL2、Linux、macOS）

このブランチは **新規テストチェーン専用の実験版 RC1** です。既存チェーンの
データディレクトリを再利用しないでください。既存 BNL が動いている Docker 環境には
共存させず、別の Docker 環境で試してください。Launcher は Docker ソケットを使用します。
管理画面は初期設定のループバックのまま使い、外部公開しないでください。

Windows では WSL2 の Ubuntu を開き、Docker/Compose が使えることを確認してから
下のコマンドを実行します。従来の Windows インストーラーの **4) BNL PQC（試験用）**
は以前の PQC ブランチ用で、RC1 は入りません。

## クイックスタート（Docker）

### 1. RC1 ブランチを新しいフォルダーにクローン

```bash
git clone --branch release/pqc-test-rc1 --single-branch https://github.com/bootarou/blockchain-network-launcher.git bnl-pqc-rc1
cd bnl-pqc-rc1
git branch --show-current # release/pqc-test-rc1
```

新規の RC1 プリセットは、ノード・ツールに
`nftdrive/bnl-catapult-server-pqc:1.0.3.9-bnl-pqc-rc.1`、
REST に `nftdrive/bnl-catapult-rest-pqc:2.4.3-bnl-pqc-rc.1` を使用します。
Explorer は iVRF 予約を表示するソースの固定コミットからビルドします。

**新規PQCチェーンの初期値:** ブロック生成の目標は **30秒**、ブロック当たり **1,000件**（Aggregateの外側と内包取引を含む）です。標準のdual構成は投票有効で、重要度・投票セットのグルーピングは720ブロックです。1ノードは検証用で、本番では独立した投票ノードと確定・同期の検証が必要です。

「Max Block Cache 10MB」は実効設定ではないため、管理画面から削除しました。1,000件は件数制限で、バイト数の上限ではありません。Aggregateを多用する場合はRESTの本文上限（1 MiB、16進JSONで取引本体は約512 KiB未満）も確認してください。

新規作成は、保存先のファイルシステムに **10 GiB未満**しか空きがない場合、チェーン生成前に停止します。これは最低限の事前確認で、継続運用には **100 GiB以上の空きがある永続SSD**を起点に、想定負荷とバックアップ込みで見積もってください。Docker DesktopではWindows側のCドライブの空きではなく、実際の `SYMBOL_TARGET_DIR` を確認してください。iVRF深さ16は1鍵で最大65,536ブロック（30秒で連続生成なら約22.8日）なので、余裕を持って次の鍵を予約してください。

既存チェーンの再起動・復元・参加では、これらの新規作成用の値で既存の設定を置き換えません。

### 2. 環境設定ファイルを作成

```bash
cp .env.example .env
```

デフォルト設定のままでも起動できます。以下を変更したい場合のみ `.env` を編集してください。

- `SYMBOL_TARGET_DIR` — ブロックチェーンデータの保存先（大容量ディスクに変更する場合）
- `ADMIN_PASSWORD` — 設定すると Web UI にログイン認証がかかります
- `BIND_ADDRESS` — デフォルトは `127.0.0.1`（ローカルのみ）。LAN や他 PC からアクセスする場合は `0.0.0.0` に変更（`ADMIN_PASSWORD` との併用推奨）

### 3. Docker イメージをビルド

```bash
docker compose build
```

> ⚠️ **Docker Compose v2.34+** (Docker Desktop 4.45+) では Bake がデフォルト有効になり、ビルドが失敗する場合があります。その場合：
>
> **PowerShell:**
> ```powershell
> $env:COMPOSE_BAKE="false"; docker compose build
> ```
> **Linux / macOS:**
> ```bash
> COMPOSE_BAKE=false docker compose build
> ```

### 4. コンテナを起動

```bash
docker compose up -d
```

### 5. ブラウザでアクセス

```
http://localhost:5173
```

> 💡 デフォルトでは `127.0.0.1` にのみバインドされるため、同じマシンからしかアクセスできません。他の PC からアクセスする場合は `.env` で `BIND_ADDRESS=0.0.0.0` を設定してください。
> `ADMIN_PASSWORD` を設定している場合は、初回アクセス時にログイン画面が表示されます。

## 使い方

### 新規ネットワーク構築（Nemesis ノード）

1. **Configuration** タブで Assembly = `dual`、Preset = `bootstrap` を選択
2. ホスト IP、フレンドリーネーム等を設定
3. **Start** で起動（設定は自動保存されます）— ネメシスブロックが生成されノードが起動

### 既存ネットワークに参加

1. **Join Network** タブでソースノードの REST API URL を入力
2. **Import Seed File** でネットワーク管理者から受け取った Seed ファイルをインポート
3. **Configuration** タブで設定を確認 → 操作ページで **Start**（設定は自動保存されます）

> ℹ️ 公式ネットワーク（mainnet / testnet）への参加機能はありません。PQC チェーンは公開 Symbol とワイヤフォーマット非互換のため、公式ノードの URL を指定した場合は取り込み時に明示的に拒否されます。

### ネットワーク共有（他ノードの招待）

1. **Share Network** タブで Seed ファイルをダウンロード
2. 参加者に Seed ファイルと REST API URL を配布

### バックアップ / リストア

1. **Backup** タブで「設定のみ」または「フル（ブロックデータ含む）」を選んで zip をダウンロード
2. リストアは zip をアップロードするだけ。復元後は画面が自動で再読み込みされます

詳細な手順・注意事項は [docs/backup-restore.md](docs/backup-restore.md) を参照してください。

### Explorer / ネットワーク公開

- **Explorer** タブで PQC 対応 Explorer（[pqc-catapult-explorer](https://github.com/bootarou/pqc-catapult-explorer)、iVRF proof 表示対応）をビルド・起動し、自ネットワークのブロックやトランザクションをブラウザで閲覧できます（デフォルトポート: `8090`）
- **Publish** タブで Cloudflare（API トークン・Zone ID・Account ID）を設定すると、ノードをインターネットに公開できます

詳しい操作手順は [MANUAL.md](MANUAL.md) を参照してください。

## プロジェクト構成

```
├── backend/
│   ├── server.ts          # Express API + WebSocket サーバー
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── App.tsx         # メインアプリケーション
│   │   ├── components/     # React コンポーネント
│   │   ├── i18n/           # 多言語リソース (ja/en)
│   │   ├── lib/            # API クライアント・ユーティリティ
│   │   └── theme/          # テーマ管理
│   ├── index.html
│   └── vite.config.ts
├── shared/                 # 実行時データ（custom-preset.yml などを生成。Git 管理外）
├── docs/                   # 手順書・障害レポート（「ドキュメント」参照）
│   └── screenshots/        # スクリーンショット
├── build/windows/          # 旧方式（Docker Desktop 前提）の Inno Setup インストーラー定義
├── draft/                  # 設計メモ・試作中の配布物
├── .env.example            # 環境設定のテンプレート
├── docker-compose.yml
├── Dockerfile
├── start.sh                # コンテナ起動スクリプト
└── MANUAL.md               # ユーザーマニュアル
```

## 技術スタック

### Frontend

- **React 19** + **TypeScript**
- **Vite** — 高速ビルド & HMR
- **Tailwind CSS 4** — ユーティリティファーストCSS
- **Lucide React** — アイコン
- **WebSocket** — リアルタイムログ・ステータス更新

### Backend

- **Node.js 24** + **TypeScript** (tsx)
- **Express 5** — REST API
- **WebSocket (ws)** — ターミナルログ配信
- **symbol-bootstrap（PQC edition）** — ノード構成・起動管理（ML-DSA-44 鍵/証明書・iVRF・PQC nemesis）
- **Docker CLI** — サイドカーコンテナ操作 (DinD パターン)

## 環境変数

`.env` ファイル（`.env.example` をコピーして作成）で設定します。

| 変数 | デフォルト | 説明 |
|------|-----------|------|
| `SYMBOL_TARGET_DIR` | `/var/lib/symbol-target` | symbol-bootstrap のターゲットディレクトリ（ブロックデータ保存先） |
| `ADMIN_PASSWORD` | （空 = 認証なし） | Web UI の管理パスワード。設定するとログイン認証が有効化 |
| `BIND_ADDRESS` | `127.0.0.1` | Web UI ポート (4000, 5173) のバインドアドレス。`0.0.0.0` で LAN / リモートからアクセス可 |
| `SYMBOL_BOOTSTRAP_REPO` | `https://github.com/bootarou/symbol-bootstrap.git` | PQC symbol-bootstrap の Git リポジトリ URL（ビルド時） |
| `SYMBOL_BOOTSTRAP_BRANCH` | `pqc-bootstrap` | 上記リポジトリのブランチ（ビルド時） |
| `NODE_ENV` | `development` | 実行環境 |
| `PORT` | `4000` | バックエンド API ポート |

## ポート一覧

| ポート | 用途 |
|--------|------|
| `5173` | Frontend (Vite dev server) — `BIND_ADDRESS` にバインド（デフォルト: ローカルのみ） |
| `4000` | Backend API & WebSocket — `BIND_ADDRESS` にバインド（デフォルト: ローカルのみ） |
| `3000` | Symbol REST Gateway (symbol-bootstrap が管理) |
| `7900` | Symbol P2P ノード (symbol-bootstrap が管理) |
| `8090` | Symbol Explorer（Explorer 起動時のデフォルト、変更可） |

## ドキュメント

- [MANUAL.md](MANUAL.md) — 詳細なユーザーマニュアル（Docker Host Mode、nodeEqualityStrategy、トラブルシューティング等）
- [docs/backup-restore.md](docs/backup-restore.md) — バックアップ / リストア手順書（バックアップの種類、ケース別の復元動作、注意事項）
- [docs/wsl-lan-setup.md](docs/wsl-lan-setup.md) — WSL2 ホストの LAN 公開手順書（mirrored モード / portproxy、ファイアウォール設定）
- [docs/join-config-sync-audit.md](docs/join-config-sync-audit.md) — 参加ノードに同期されない設定の棚卸し（REST から取得できない設定と、同期が途中で止まる原因）
- [docs/incident-2026-07-04-join-node-crash.md](docs/incident-2026-07-04-join-node-crash.md) — 障害レポート：JOIN ノードがエポック2到達後にクラッシュループする問題

## ブランチ構成

BNL は用途別のブランチで提供しています。`main` は公式 catapult イメージ（`symbolplatform/symbol-server`）だけを使う標準版です。Windows インストーラー（`BNL-Setup.bat`）では、上の 4 つを「種類（edition）」として選びます。

| インストーラーでの名前 | ブランチ | 既定の catapult イメージ | 内容 |
|---|---|---|---|
| 1) BNL client（既定） | `feat-empty-block-policy-cf` | `nftdrive/bnl-catapult-server:1.0.3.9-cf1-ebp-fpg` | BNL 版 catapult（chainFinalizationHeight / emptyBlockPolicy / FPG）。公式 1.0.3.9 / 1.0.3.7 / 1.0.3.6 も選択可 |
| 2) Symbol official client | `main` | `symbolplatform/symbol-server:gcc-1.0.3.9` | 公式 catapult のみ。1.0.3.6 / 1.0.3.7 / 1.0.3.9 から選択 |
| 3) BNL Custom（開発者向け） | `feat-custom-catapult` | 同上（公式のまま） | 自前ビルドの catapult イメージを検証する土台 |
| 4) BNL PQC（試験用） | `feat-empty-block-policy` | `nftdrive/bnl-catapult-server-pqc:1.0.3.9-bnl-ebp` | PQC 版 + 空ブロック抑制。非公式・実験的な試験用で、mainnet / testnet には参加不可 |
| （一覧には表示しない） | `feat-PQC-custom-catapult` | `nftdrive/bnl-catapult-server-pqc:1.0.3.9-bnl` | 耐量子計算機暗号（PQC）専用版（空ブロック抑制なし） |

`feat-PQC-custom-catapult` はインストーラーの選択肢に表示しませんが、ブランチ名を入力すればインストールできます。

派生の系統は 2 本に分かれます。ブランチ名からは読み取れませんが、**`-cf` が付く方が非 PQC** です。

```
main
 ├─ feat-custom-catapult            … カスタムイメージ対応（非 PQC）
 │   └─ feat-empty-block-policy-cf  … BNL 統合イメージを既定に
 └─ feat-PQC-custom-catapult        … PQC 専用
     └─ feat-empty-block-policy     … PQC + 空ブロック抑制
```

### feat-custom-catapult

`.env` の `CUSTOM_SERVER_IMAGE` / `CUSTOM_CONFIG_PATCHES` で、ローカルビルドの catapult イメージと追加 config プロパティを Configuration の選択肢に加えられます。未設定なら main と同じ動作で、既定イメージは公式のままです。追加したキーは Configuration UI で編集でき、REST の `/network/properties` にも公開されます。設定例は [.env.example](.env.example) に記載しています。

### feat-empty-block-policy-cf

`feat-custom-catapult` の子孫です。非 PQC の統合 BNL イメージ `nftdrive/bnl-catapult-server:1.0.3.9-cf1-ebp-fpg` を既定で提供します。`chainFinalizationHeight`（ブロック生成を停止するチェーンの高さ）、`emptyBlockPolicy`（空ブロック抑制）、FPG（ファイナライズ停止の修正機能）に対応し、必要な config プロパティを自動注入します。mainnet / testnet でも「BNL Catapult 1.0.3.9 FPG」を選べます。詳細は `main` の README を参照してください。

### feat-PQC-custom-catapult

耐量子計算機暗号版です。symbol-bootstrap も `pqc-bootstrap` ブランチ（ML-DSA-44 の鍵・証明書、iVRF による VrfKeyLink）を使い、UI も PQC 専用に絞られています。

> ⚠️ **公式ネットワーク（mainnet / testnet）には参加できません。** 公式ノードの URL を指定すると、取り込み時に `official Symbol network (ed25519)` エラーで明示的に拒否されます。

### feat-empty-block-policy

`feat-PQC-custom-catapult` の子孫です。空ブロック抑制ポリシー（`emptyBlockPolicy`）を追加し、private / data chain では `heartbeat`（既定 86400 秒間隔）を既定値にします。トランザクションが無い間もブロックを生成し続ける従来動作（`normal`）に対して、ディスク消費を抑えられます。

### 派生ブランチを運用する場合

`main` の取り込み状況は次のとおりです（2026-10-18 時点）。

- `feat-custom-catapult` / `feat-empty-block-policy-cf` — 取り込み済み。ただし Windows インストーラー（`install.ps1`）関連の変更は含みません。インストーラーは常に `main` の `install.ps1` が使われるため、動作への影響はありません。
- `feat-PQC-custom-catapult` / `feat-empty-block-policy` — 2026-08-18 以降の `main` の変更は、個別に適用した一部の修正を除いて取り込んでいません。

**main の修正は定期的に取り込んでください。** 取り込みが遅れると、JOIN ノードの `proof.index.dat` 問題やクラッシュ自動復旧、インフレーション設定の不一致対策といった既知の障害対策が入らないまま運用することになります。これらは catapult のバージョンや PQC の有無に依存しないため、どの派生ブランチでも同じ問題が発生します。

## 関連リポジトリ

| | |
|---|---|
| [bnl-catapult-pqc](https://github.com/bootarou/bnl-catapult-pqc) | PQC catapult 本体モノレポ（server / REST / SDK v3。総括資料 [PQC-SUMMARY.md](https://github.com/bootarou/bnl-catapult-pqc/blob/feat-VRF/votiong/PQC-SUMMARY.md)） |
| [symbol-bootstrap `pqc-bootstrap`](https://github.com/bootarou/symbol-bootstrap/tree/pqc-bootstrap) | 本ランチャーが同梱する PQC ネットワーク生成 CLI |
| [pqc-catapult-explorer](https://github.com/bootarou/pqc-catapult-explorer) | 本ランチャーがビルド・起動する PQC Explorer |
| [pqc-catapult-sdk-v3](https://github.com/bootarou/pqc-catapult-sdk-v3) | PQC チェーン向けアプリ開発用 JavaScript SDK |
| [custom-catapult-chainFinalizationHeight](https://github.com/bootarou/custom-catapult-chainFinalizationHeight) | 非 PQC のカスタム catapult（旧系統。従来版ランチャーは `main` ブランチを使用） |
| Docker Hub `nftdrive/bnl-catapult-server-pqc` / `bnl-catapult-rest-pqc` | PQC ノード / REST イメージ |

## ライセンス

ISC
