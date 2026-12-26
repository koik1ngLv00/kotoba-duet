# GitHub Pages 公開手順（プロダクトオーナー用）

Muse 側には GitHub のログイン情報がないため、公開はオーナーの
GitHub アカウントで実施する。所要時間の目安は10分程度。

## 1. リポジトリを作成する

1. GitHub にログインし、右上「+」→「New repository」
2. Repository name: `kotoba-duet`（任意）
3. Public を選択する（コードに秘密情報は含まれていない。
   Private の場合、GitHub Pages の利用可否はプランによる）
4. 「Add a README file」などはチェックせず、空のリポジトリで作成する

## 2. ソースを push する

Muse から受け取った zip を展開し、そのフォルダで実行する。
`<ユーザー名>` は自分の GitHub ユーザー名に置き換える。

```sh
cd kotoba-duet
git init -b main        # 既に .git がある場合は不要
git add -A
git commit -m "Phase 0.1 通信プロトタイプ"   # コミット済みの場合は不要
git remote add origin https://github.com/<ユーザー名>/kotoba-duet.git
git push -u origin main
```

## 3. GitHub Pages を有効化する

1. リポジトリの Settings → Pages
2. 「Build and deployment」の Source を **GitHub Actions** にする
3. Actions タブで「Deploy to GitHub Pages」が成功するのを確認する
   （push のたびに自動テスト実行 → 公開される）

## 4. 公開URLを確認する

```
https://<ユーザー名>.github.io/kotoba-duet/
```

このURLを Muse と ChatGPT に共有してください。
単一HTML版は `https://<ユーザー名>.github.io/kotoba-duet/dist/kotoba-duet-test.html`
でも開けます。

## 5. 実機・異ネットワーク検証

`TEST_RECORD.md` のチェックリストに沿って実施し、結果を記録する。
うまくいかない場合は、両画面の「通信ログ」をコピーして共有してください。
