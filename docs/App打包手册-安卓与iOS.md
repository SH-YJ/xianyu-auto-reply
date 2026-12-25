# App 打包手册（Android / iOS）

适用项目：`xianyu-mobile`（Expo SDK 57 + expo-router，RN 0.86 / React 19）。
同一套代码既导出 Web（部署在 `/m`），也打包成安卓 APK/AAB 与 iOS IPA。

> 服务器地址不写死在安装包里：App 首次启动进入登录页，地址胶囊可点击修改并测试连接。因此**一个安装包可以对接任意服务器**。

---

## 一、打包方式选择

| 方式 | 适用场景 | 前置条件 |
| --- | --- | --- |
| **EAS Build（云端，推荐）** | 无 Mac、不想配 Android Studio/Xcode；需要正式签名与商店包 | Expo 账号（免费额度有限）、Apple Developer（iOS 分发需要） |
| 本地构建 Android | 内网分发、调试包、无需 Expo 账号 | Windows/macOS + JDK 17 + Android Studio |
| 本地构建 iOS | 已装 Xcode 的 Mac | macOS + Xcode + Apple 开发者证书 |

`eas.json` 已存在，默认提供 `preview`（APK、内部分发）与 `production`（APK）两个 profile。

---

## 二、版本与标识（打包前确认）

配置文件：`xianyu-mobile/app.json`

| 字段 | 当前值 | 说明 |
| --- | --- | --- |
| `version` | `1.0.11` | 用户可见版本号，每次发版递增 |
| `ios.bundleIdentifier` | `com.xianyu.mobile` | iOS 唯一标识，上架后不可更改 |
| `android.package` | `com.xianyu.mobile` | 安卓包名，上架后不可更改 |
| `android.usesCleartextTraffic` | `true` | 允许 http 服务器（自建后台常用） |
| `scheme` | `xianyu-mobile` | 深链协议，登录/路由回调使用 |
| `experiments.baseUrl` | `/m` | **仅 Web 生效**；原生不受影响，勿删 |

发版前最少要改：

```jsonc
{
  "expo": {
    "version": "1.0.12",
    "ios": { "buildNumber": "12" },          // 每次上传 TestFlight/App Store 必须递增
    "android": { "versionCode": 12 }          // 每次上传应用商店必须递增
  }
}
```

> 也可以让 EAS 自动递增：`production` profile 里加 `"autoIncrement": true`，或构建时用 `--auto-submit` 配套的版本策略。

图标资源（`assets/`）：

- `icon.png`：1024×1024，无透明通道（iOS 不允许 alpha）
- `android-icon-foreground/background/monochrome.png`：安卓自适应图标
- `favicon.png`：仅 Web
- `splash-icon.png`：启动图，当前未在 `app.json` 声明 `splash`，如需自定义启动图要加 `expo-splash-screen` 配置

---

## 三、首次准备

环境要求：Node.js 20+（Expo SDK 57 最低要求）、npm 10+；本地打安卓还需 JDK 17 + Android SDK，本地打 iOS 需 macOS + Xcode 16+。

```bash
cd xianyu-mobile
npm ci --legacy-peer-deps      # 项目 typescript 6 与部分包 peer 声明冲突，必须带此参数
npx expo-doctor                # 检查依赖版本与配置问题
```

EAS 方式还需要：

```bash
npm install -g eas-cli        # 或 npx eas-cli@latest
eas login                     # 登录 Expo 账号（app.expo.dev 注册）
eas init                      # 关联项目，向 app.json 写入 extra.eas.projectId
```

`eas init` 会修改 `app.json`（新增 `extra.eas.projectId`）和 `eas.json`（补齐 `appVersionSource` 等）。这两个改动需要提交到仓库。

---

## 四、Android 打包

### 1. EAS 内部分发（APK，最快）

```bash
eas build -p android --profile preview
```

产物：构建结束后终端给出下载链接，也可在 expo.dev 的 Build 页面下载 `.apk`，直接发给测试同学安装（需允许「安装未知来源应用」）。

### 2. 应用商店（AAB）

商店要求 AAB，需要把 `eas.json` 的 production profile 改为：

```jsonc
{
  "build": {
    "production": {
      "android": {
        "buildType": "app-bundle"
      }
    }
  }
}
```

```bash
eas build -p android --profile production
```

首次构建时 EAS 会询问密钥：

- **Generate a new keystore**：由 EAS 生成并托管（推荐，后续构建自动复用）
- **Upload existing keystore**：已有 `.jks` 时上传

> keystore 一旦用于上架就不能更换，否则无法覆盖安装；务必把 `eas credentials` 里的 keystore 备份到安全位置。

上传 Google Play（需要 Play Console 服务账号 JSON）：

```bash
eas submit -p android --profile production
```

国内应用商店（华为/小米/OPPO/vivo/应用宝）无法用 `eas submit`，下载 AAB 后手动上传；部分商店直接收 APK，用 `preview` 产物即可。

### 3. 本地构建（不使用 EAS）

```bash
# 生成原生工程（会新增 android/ 目录，建议先提交 git 再执行）
npx expo prebuild -p android

cd android
./gradlew assembleRelease     # 产物: app/build/outputs/apk/release/app-release.apk
./gradlew bundleRelease       # 产物: app/build/outputs/bundle/release/app-release.aab
```

说明：

- 本地 release 包默认使用 debug keystore，**不能上架**。正式包需在 `android/app/build.gradle` 配置 `signingConfigs.release`，或把 EAS 生成的 keystore 放进来。
- `android/` 目录生成后即成为「原生工程」，后续改 `app.json` 的图标/包名不会自动同步，需要重新 `prebuild --clean`。不加 `--clean` 时手改的原生配置会被保留。
- Windows 上 Gradle 首次构建需联网下载依赖，建议配置国内 Maven 镜像或代理。

---

## 五、iOS 打包

iOS 必须使用 Apple 开发者账号（个人/公司 99 美元/年）才能安装到真机或上架。**Windows 无法本地构建 iOS**，二选一：

### 1. EAS Build（推荐，无需 Mac）

```bash
eas build -p ios --profile production
```

首次构建会要求登录 Apple 账号，EAS 自动完成：

- 创建/复用分发证书（Distribution Certificate）
- 创建 App ID 与描述文件（Provisioning Profile）
- 注册测试设备（internal distribution 时）

产物为 `.ipa`，可：

```bash
eas submit -p ios --profile production    # 上传 App Store Connect / TestFlight
```

内部分发（Ad Hoc，需要把设备 UDID 注册进描述文件）：

```bash
eas build -p ios --profile preview
```

### 2. 本地构建（macOS + Xcode）

```bash
npx expo prebuild -p ios
npx pod-install               # 或 cd ios && pod install
open ios/*.xcworkspace
```

在 Xcode 中选择真机/Any iOS Device → Product → Archive → 分发（App Store Connect / Ad Hoc / Development）。

### 3. 不走 TestFlight / App Store 的分发

| 方案 | 账号要求 | 用户如何安装 | 数量 / 有效期 | 适用场景 |
| --- | --- | --- | --- | --- |
| **Ad Hoc（推荐）** | 付费开发者账号（$99/年） | 手机 Safari 打开安装链接；或 Apple Configurator / Sideloadly 装 `.ipa` | 每类设备 100 台/年；描述文件 1 年 | 客户/同事小范围内测 |
| Development 签名 | 免费 Apple ID 或付费账号 | Xcode 直连设备安装 | 免费：7 天、最多 3 个 App；付费：1 年 | 自己调试 |
| Enterprise（企业计划） | 企业开发者账号（$299/年，需公司资质审核） | 自有 HTTPS 的 manifest 链接 / MDM 推送 | 9999 台；证书 1 年，违规易被吊销 | 公司内部大规模 |
| 第三方「企业签名」 | 交给服务商 | 扫码安装 | 证书随时可能被吊销 | 不建议用于正式业务 |
| TrollStore / 越狱 | 无 | 本机安装 | 仅特定 iOS 版本 | 不可作为交付方案 |

#### Ad Hoc（EAS，最省事）

1. 注册设备 UDID（**必须在构建前完成**）：

```bash
eas device:create        # 生成注册链接，用目标 iPhone 的 Safari 打开并安装描述文件
eas device:list          # 确认设备已登记
```

2. 构建内部分发包（`eas.json` 的 `preview` 已配置 `"distribution": "internal"`，即 Ad Hoc）：

```bash
eas build -p ios --profile preview
```

3. 安装：

- 构建完成后，用目标 iPhone 的 Safari 打开 EAS 给出的安装页 → 「Install」；
- 或下载 `.ipa` 后，用 Mac 的 Apple Configurator 2 拖入设备，Windows 可用 Sideloadly 安装。

4. 注意：

- 未登记 UDID 的设备安装会失败（提示「无法安装此 App」）；
- 新增设备后必须**重新构建**，旧包不含新设备的描述文件；
- Ad Hoc 描述文件 1 年到期，到期前需用新描述文件重新打包并覆盖安装；
- 设备数量上限按「设备类型」（iPhone/iPad 各 100 台）计算，当年移除设备也不释放名额，次年续费后才重置。

#### 用自有服务器做 OTA 安装（可选）

不想依赖 EAS 安装页时，把 `.ipa` 和 `manifest.plist` 放到自己的 HTTPS 站点（必须有效证书，自签名证书无法安装）：

```bash
# 目录结构
/var/www/ios/app.ipa
/var/www/ios/manifest.plist
```

```xml
<!-- manifest.plist -->
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
  <key>assets</key><array><dict>
    <key>kind</key><string>software-package</string>
    <key>url</key><string>https://your-domain.com/ios/app.ipa</string>
  </dict></array>
  <key>metadata</key><dict>
    <key>bundle-identifier</key><string>com.xianyu.mobile</string>
    <key>bundle-version</key><string>1.0.12</string>
    <key>kind</key><string>software</string>
    <key>title</key><string>闲鱼管家</string>
  </dict>
</dict></array></dict></plist>
```

用户在 iPhone Safari 打开：

```
itms-services://?action=download-manifest&url=https://your-domain.com/ios/manifest.plist
```

（做成一个网页按钮跳转该链接即可；微信/QQ 内置浏览器不支持，需「在浏览器中打开」。）

#### 企业证书 / 第三方签名

- Enterprise 账号审核周期长（需 D-U-N-S 编号与公司资质），且苹果对「对外分发」查得很严，被判定滥用会直接吊销证书，届时所有已安装设备打不开 App。
- 国内第三方「企业签名/超级签名」本质是借用他人证书重签，证书吊销即失效，且 `.ipa` 会经过第三方，**存在代码与数据风险**，不建议承载真实业务账号。

#### 免费 Apple ID 自签 IPA（爱思助手 / 轻松签，7 天有效）

思路：在 Mac 上编译出**未签名 IPA** → 在 Windows 用签名工具以免费 Apple ID 重签 → 通过数据线装到自己的 iPhone。适合个人长期自用，不适合交付客户。

##### 0. 构建前确认配置

- `app.json` 的 `ios.bundleIdentifier` 要换成一个属于你的唯一值（默认 `com.xianyu.mobile` 若已被注册过，免费签名会报「An App ID with Identifier ... is not available」）：

```jsonc
"ios": {
  "bundleIdentifier": "com.yourname.xianyu",
  "infoPlist": {
    "NSPhotoLibraryUsageDescription": "用于选择商品图片上传",
    "NSAppTransportSecurity": { "NSAllowsArbitraryLoads": true }
  }
}
```

- 换 bundle id 后必须重新 `prebuild`，否则原生工程里还是旧 id；改 id 后旧包无法覆盖升级，需要卸载重装。
- `NSPhotoLibraryUsageDescription` 必须存在，否则选图时 App 会直接闪退；`NSAllowsArbitraryLoads` 用于允许 http 自建服务器（iOS 默认只允许 https）。

##### 1. Mac 上生成原生工程

```bash
cd xianyu-mobile
npm ci --legacy-peer-deps
npx expo prebuild -p ios --clean    # --clean：按 app.json 重新生成，旧改动会被覆盖
npx pod-install                     # 安装 Pods，生成 app.xcworkspace
```

##### 2. 编译 Release 包（不带签名）

```bash
xcodebuild -list -workspace ios/app.xcworkspace     # 确认 scheme 名（当前为 app）
xcodebuild \
  -workspace ios/app.xcworkspace \
  -scheme app \
  -configuration Release \
  -sdk iphoneos \
  -derivedDataPath build \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
  build
```

产物：`build/Build/Products/Release-iphoneos/app.app`

> Expo 工程的 Xcode 构建阶段已包含「Bundle React Native code and images」，会自动把 JS 与图片打进 `main.jsbundle`。**不需要**手工执行 `react-native bundle`，也**不要**改 `AppDelegate.swift`（网传教程里的这两步是旧版 RN CLI 的写法，Expo 项目照做反而会白屏）。

##### 3. 打成未签名 IPA

```bash
mkdir -p Payload
cp -R build/Build/Products/Release-iphoneos/app.app Payload/
zip -qry xianyu-mobile-unsigned.ipa Payload
```

##### 4. 没有 Mac：把编译搬到云端

编译 iOS 必须要 macOS 环境，但可以「借」：

| 方式 | 成本 | 说明 |
| --- | --- | --- |
| **GitHub Actions（macOS runner）** | 免费（公开仓库不限时长；私有仓库每月 2000 分钟，macOS 按 10 倍折算 ≈ 200 分钟） | 一次配置，之后点按钮出包，最推荐 |
| Codemagic / Bitrise 免费额度 | Codemagic 约 500 分钟/月 macOS | 网页操作，连 Git 仓库即可，无需写 YAML |
| 租云 Mac（MacinCloud、腾讯云/阿里云 Mac 实例） | 按小时计费 | 远程桌面进 macOS，手敲第 1~3 步命令，最灵活 |
| 借朋友的 Mac / 二手 Mac mini | 一次性 | 只装 Xcode 跑一次也可以 |

**GitHub Actions 方案（可直接用）**

在仓库根目录创建 `.github/workflows/ios-unsigned.yml`：

```yaml
name: Build unsigned iOS IPA

on:
  workflow_dispatch:

jobs:
  build:
    runs-on: macos-15
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
          cache-dependency-path: xianyu-mobile/package-lock.json

      - name: Install dependencies
        working-directory: xianyu-mobile
        run: npm ci --legacy-peer-deps

      - name: Expo prebuild
        working-directory: xianyu-mobile
        run: npx expo prebuild -p ios --clean

      - name: Install Pods
        working-directory: xianyu-mobile
        run: npx pod-install

      - name: Build (unsigned)
        working-directory: xianyu-mobile
        run: |
          set -e
          xcodebuild -list -workspace ios/app.xcworkspace
          xcodebuild \
            -workspace ios/app.xcworkspace \
            -scheme app \
            -configuration Release \
            -sdk iphoneos \
            -derivedDataPath build \
            CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
            build

      - name: Package IPA
        working-directory: xianyu-mobile
        run: |
          mkdir -p Payload
          cp -R build/Build/Products/Release-iphoneos/app.app Payload/
          zip -qry xianyu-mobile-unsigned.ipa Payload

      - uses: actions/upload-artifact@v4
        with:
          name: xianyu-mobile-unsigned-ipa
          path: xianyu-mobile/xianyu-mobile-unsigned.ipa
```

使用：

1. 代码推到 GitHub（私有仓库即可，Actions 页 → 该 workflow → Run workflow）；
2. 等 15~30 分钟，在 Actions 运行记录的 **Artifacts** 下载 `xianyu-mobile-unsigned-ipa`；
3. 回到 Windows，按第 5 步用爱思助手签名安装。

注意：

- `macos-15` 自带 Xcode 16；若 Expo SDK/RN 要求特定版本，加一步 `sudo xcode-select -s /Applications/Xcode_16.2.app`（先 `ls /Applications | grep Xcode` 看可用版本）。
- 每次跑都会重新 `npm ci` + `pod install`，约 15 分钟起；需要频繁出包时，后续可加 `actions/cache` 缓存 npm 与 Pods。
- 私有仓库不要把 `.env`、签名证书、Apple ID 密码提交上去；本方案只需要源码。
- 用 Codemagic 时，构建脚本就是上面的 `npm ci → prebuild → pod-install → xcodebuild → zip`，产物在 `xianyu-mobile/xianyu-mobile-unsigned.ipa`。

> 如果不想每周重签、也不想折腾云编译：**花钱买 $99/年开发者账号 + EAS 云构建**（`eas build -p ios --profile preview`）可以完全不碰 Mac，也无需爱思，安装包 1 年有效、最多 100 台设备。

##### 5. Windows + 爱思助手签名安装

1. 安装爱思助手，数据线连接 iPhone，手机上点「信任此电脑」。
2. 爱思助手 → **工具箱 → IPA 签名 → 使用 Apple ID 签名**。
3. 添加 `xianyu-mobile-unsigned.ipa`，输入自己的 Apple ID 与密码；开启双重认证时按提示输入验证码。
4. 点「开始签名」：工具会自动申请开发者证书、写入当前设备 UDID 的描述文件，并安装到手机。
5. 首次打开若提示未受信任：设置 → 通用 → **VPN与设备管理** → 信任对应开发者。
6. iOS 16 及以上还需：设置 → 隐私与安全性 → **开发者模式** → 打开 → 重启手机。

替代工具：轻松签 / 全能签（同类做法，导入 IPA 后用 Apple ID 或证书重签）。这类工具都能拿到你的 IPA 与 Apple ID，尽量在本机操作，别用公共电脑。

##### 6. 到期续签

- 免费签名 **7 天过期**，表现为点击图标闪退；到期前重复第 5 步重新签名安装即可。
- 用**同一个 Apple ID + 同一个 bundle id** 覆盖安装，App 数据（登录态、账号配置）通常保留；仍建议重要配置先备份。
- 免费账号限制：同时最多 3 个自签 App；不能使用推送、Associated Domains 等需要付费账号的能力；描述文件只包含自己设备的 UDID，**无法安装到别人的手机**。

##### 7. 需要多人/长期使用怎么办

- 1 年期、可装 100 台：回到上面的 **Ad Hoc（EAS `preview`）**，需要 $99/年开发者账号；
- 公司内部大规模：Enterprise 计划；
- 千万不要用第三方「企业证书」给客户装机，证书吊销后所有设备立即无法打开。

### 4. HTTP 服务器的额外配置（重要）

Android 已在 `app.json` 开启 `usesCleartextTraffic`；iOS 默认禁止 http，若后端是 `http://ip:8099` 这类地址，App 内所有请求会直接失败。需要在 `app.json` 增加：

```jsonc
{
  "expo": {
    "ios": {
      "infoPlist": {
        "NSAppTransportSecurity": {
          "NSAllowsArbitraryLoads": true
        }
      }
    }
  }
}
```

> 上架审核可能追问原因，可在备注里说明「用户自建服务器，地址由用户填写」。若线上已有 HTTPS 域名，建议改用 https 并删除该配置。

---

## 六、原生权限与配置核对

| 功能 | 依赖 | 需要确认 |
| --- | --- | --- |
| 选图/上传商品图 | `expo-image-picker` | 首次调用会弹相册权限；iOS 需在 `app.json` 的 `ios.infoPlist` 加 `NSPhotoLibraryUsageDescription` 文案 |
| 选文件 | `expo-document-picker` | 一般无需额外权限 |
| Token 安全存储 | `expo-secure-store` | 原生走 Keychain/Keystore；卸载重装会清空，属预期 |
| 极验滑块 | `react-native-webview` | 登录验证码在 WebView 中加载 gt.js，需联网；WebView 内点击由 `onMessage` 回传 |
| 聊天/图片 | 服务器 `/static` | 图片地址为 http 时同样受 ATS（iOS）限制 |
| 二维码展示 | `react-native-qrcode-svg` | 无原生权限 |

建议在 `app.json` 补充权限说明（否则 iOS 审核可能直接拒绝）：

```jsonc
{
  "expo": {
    "ios": {
      "infoPlist": {
        "NSPhotoLibraryUsageDescription": "用于选择商品图片上传",
        "NSCameraUsageDescription": "用于拍摄商品图片"
      }
    }
  }
}
```

---

## 七、开发调试（不打正式包时）

```bash
# 真机调试：手机装 Expo Go，扫终端二维码（仅限 JS 层改动）
npx expo start

# 需要原生模块/自定义配置调试时，用本地原生调试包
npx expo run:android        # 需 Android Studio + JDK 17
npx expo run:ios            # 仅 macOS + Xcode
```

> 当前 `eas.json` 没有 `development` profile，也没装 `expo-dev-client`。若要用 EAS 打 development build，先 `npx expo install expo-dev-client`，再在 `eas.json` 增加：
> `"development": { "developmentClient": true, "distribution": "internal" }`。

注意：

- 手机与电脑需在同一局域网，`npx expo start --tunnel` 可跨网段。
- Expo Go 不支持部分自定义原生配置，遇到与正式包表现不一致时，以 development build 为准。
- 安卓真机连不上自建 http 服务时，先确认地址用的是电脑局域网 IP（不是 `localhost`），且后端监听 `0.0.0.0`。

---

## 八、安装后自检清单

- 首次启动 → 登录页 → 点服务器地址胶囊可修改并「测试并保存」成功
- 登录（账号密码 / 邮箱 / 手机验证码三种方式）与滑块验证正常
- 消息页：默认选中上次账号并自动连接，顶部显示「连接中…」随后变绿点；收发消息、已读状态正常
- 底部 Tab：消息 / 团购券码 / 素材库 / 我的；中间「发布商品」按钮可点
- 素材库：新建素材可上传图片、类目按文案推荐、左滑删除
- 商品/订单：按消息页所选账号过滤，图片可正常显示（http 图片需确认 ATS/cleartext 配置）
- 深色模式切换后无白屏/黑块
- 切后台再回前台，WebSocket 能重连（约数秒内恢复绿点）

---

## 九、常见问题

| 现象 | 原因与处理 |
| --- | --- |
| `eas build` 报未关联项目 | 未执行 `eas init`，或 `app.json` 缺 `extra.eas.projectId` |
| `npm ci` 报 peer 冲突 | 必须加 `--legacy-peer-deps`（项目内 typescript 6 与部分包声明冲突） |
| iOS 上所有请求失败、登录转圈 | 后端为 http，未配置 `NSAllowsArbitraryLoads`；或域名证书无效 |
| Android 上 http 请求被拦 | 确认 `android.usesCleartextTraffic: true` 未被改动；Android 9+ 默认禁止明文 |
| 图片能显示但上传失败 | 后端 `client_max_body_size` / 接口超时；Nginx 默认 1MB，本项目已配 50m |
| 极验滑块白屏 | WebView 无法访问外网，或手机时间不准导致签名失败 |
| 卸载重装后要重新登录 | `expo-secure-store` 存在 Keychain/Keystore，卸载即清除，属预期 |
| 上架被拒：缺少权限说明 | 补 `NSPhotoLibraryUsageDescription` / `NSCameraUsageDescription` |
| iOS 安装提示「无法安装此 App」 | 设备 UDID 未登记（Ad Hoc），或描述文件已过期；重新 `eas device:create` 后重建 |
| iOS 安装后被系统拦截 | 设置 → 通用 → VPN与设备管理 → 信任对应开发者证书；企业/自签包还需注意证书是否被吊销 |
| 新版本装不上（覆盖安装失败） | 安卓签名不一致（换了 keystore）或 `versionCode` 未递增；iOS `buildNumber` 未递增 |
| 本地 Android 构建后改图标无效 | 已生成 `android/` 原生工程，需 `npx expo prebuild --clean` 重新生成 |
| 打出的包打开是白屏 | 多为打包时 JS 异常：用 `development` build 连 Metro 看红屏日志；或检查是否误改了 `experiments.baseUrl` |

---

## 十、命令速查

```bash
cd xianyu-mobile

# 依赖 / 体检
npm ci --legacy-peer-deps
npx expo-doctor

# EAS
eas login
eas init
eas build -p android --profile preview        # APK 内测
eas build -p android --profile production     # 商店包（按 eas.json 配置）
eas build -p ios --profile production         # IPA
eas submit -p ios --profile production        # 上 TestFlight / App Store
eas submit -p android --profile production    # 上 Google Play
eas build:list                                 # 构建记录
eas credentials                                # 查看/备份签名

# 本地
npx expo prebuild -p android && cd android && ./gradlew assembleRelease
npx expo prebuild -p ios && npx pod-install   # 仅 macOS
npx expo run:android                          # 开发调试（连接真机）
```

> 产物命名建议：`xianyu-mobile-<version>-<profile>-<日期>.apk`，便于与 Docker 部署的后端版本对照。
