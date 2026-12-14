# Akaire のリリース手順

Akaire は Obsidian の Community directory に登録済みです。新しい版は、タグを push すると GitHub Actions がリリースを作り、directory がそれを自動で審査します。

## リリースの手順

1. main で lint、テスト、build が通ることを確かめる。

   ```sh
   pnpm run lint:css && pnpm run lint:ts && pnpm test && pnpm run build
   ```

2. 次の4ファイルのバージョンを `x.y.z` 形式で揃えて上げる。
   - `manifest.json` の `version`
   - `package.json` の `version`
   - `package-lock.json` の `version`（2か所）
   - `versions.json`（`"x.y.z": "<minAppVersion>"` の行を足す）

3. `Release x.y.z` というコミットを作り、同じ名前のタグ（`v` なし）を付けて push する。

   ```sh
   git commit -m "Release x.y.z"
   git tag -s x.y.z -m x.y.z
   git push origin main
   git push origin x.y.z
   ```

4. `.github/workflows/release.yml` が動く。lint、テスト、build、タグと `manifest.json` の一致確認、成果物の attestation を行い、`main.js`、`manifest.json`、`styles.css` を添付した GitHub Release を作る。

5. [community.obsidian.md](https://community.obsidian.md/) のダッシュボードで、その版の審査結果を見る。出ていなければ「Check for new releases」を押す。

## 審査で見られること

- Error が1件でもあると、その版は Failed になる。直して次の版を出す。
- Warning と Recommendation では Failed にならない。
- リリース前に確かめたい場合は、ダッシュボードの「Review branch」でブランチを審査にかけられる。

これまでに Failed や Warning になった項目:

- 理由の書かれていない ESLint の無効化コメント（`eslint-disable` など）は Error になる。無効化が必要なら `-- 理由` を付ける。
- 線の種類や色を指定した `text-decoration` は CSS lint の Warning になる。指摘箇所の下線は枠線と背景画像で描いている。
- `fs` と `child_process` の使用、クリップボードの使用は、毎回 Warning か Recommendation として表示される。CLI の実行に必要なので残している。用途は README の「Local system access」に書いてある。

## 守るルール

版を出す前に、変更が次の文書に反していないか確かめる。

- [Developer policies](https://docs.obsidian.md/community-directory/developer-policies): テレメトリ、自己更新、難読化は禁止。通信先、vault の外のファイルへのアクセス、アカウントや支払いが必要なことは README に書く。
- [Submission requirements for plugins](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins): 説明文は250文字以内でピリオドで終える。Node.js の API を使うので `isDesktopOnly` は `true` のままにする。
- [Plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines)
- [Manifest](https://docs.obsidian.md/Reference/Manifest)

通信先やローカルへのアクセスを増やす変更では、README の「Network use」と「Local system access」も同じコミットで更新する。
