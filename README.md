# 地区闹钟 Region Alarm

<p align="center">
  <img src="./assets/region-alarm-icon-gray.png" width="128" alt="地区闹钟图标" />
</p>

一个根据地理位置触发提醒的 Expo + React Native 应用。选择目的地并设置半径，手机进入提醒区域时发送本地通知，适合坐公交、地铁或高铁时防止坐过站。

> 当前版本是公开内测版，不应当作为安全关键型闹钟使用。后台定位、通知声音和触发延迟会受到操作系统、权限、静音/专注模式与省电策略影响。

## 下载体验

- Android：在 [GitHub Releases](https://github.com/errorghostcyh/region-alarm/releases/latest) 下载最新 APK。
- iOS：暂未提供公开安装包，可从源码创建开发构建后真机测试。

## 已实现

- 搜索高铁站、地铁站和公交站，并将结果设为目的地。
- 点击地图设置提醒中心（iOS）。
- 100 米至 2000 米提醒半径，并实时显示提醒区域（iOS）。
- 前台精确定位 + 后台位置更新 + 系统 Geofencing 双重判断。
- Haversine 距离计算、位置精度过滤和进入区域复核。
- 本地通知、声音、震动、30 秒防重复触发。
- 目的地、半径和监听状态保存在本机。
- 无后端、无账号、无数据库，核心距离计算在设备本地完成。

## 平台状态

| 平台 | 当前能力 | 说明 |
| --- | --- | --- |
| iOS | 完整地图、站点搜索、后台围栏、本地通知 | 使用 Apple MapKit；后台能力必须用独立构建测试，不能只依赖 Expo Go。 |
| Android | 站点搜索、后台定位、距离判断、本地通知 | v1.0.2 暂不初始化原生地图，避免未配置 Google Maps SDK Key 时启动闪退。尚未完成 Android 真机验收。 |

Android 恢复完整地图前，需要由项目维护者配置 Google Maps SDK for Android Key，并重新构建；普通用户不需要也不应该输入自己的 Key。

## 本地运行

需要 Node.js、npm，以及一台安装了 Expo Go 或开发构建的手机。

```bash
npm install
npx expo start
```

需要测试后台定位、原生站点搜索等能力时，请使用开发构建：

```bash
npx expo prebuild
npx expo run:ios
```

Android 本地原生构建需要安装 Android Studio 和 Android SDK。

## 可选的高德交通图层

基础站点搜索不要求用户填写高德 Key。批量交通站点和公交/地铁线路图层属于可选功能，由开发者在构建环境中提供高德 Web 服务 Key：

```bash
cp .env.example .env
```

随后仅在本机 `.env` 中填写 Key。不要把真实 Key 提交到 GitHub；正式产品还应通过服务端代理保护 Web 服务凭据与调用额度。

## 项目结构

```text
App.tsx                         MVP 主界面、定位、围栏与通知逻辑
app.json                        Expo 权限、插件、包名与版本配置
modules/station-search/         iOS MapKit / Android Geocoder 原生站点搜索
plugins/                        本地通知构建配置
assets/                         应用图标
RELEASE_CHECKLIST.md            上线与真机验收清单
docs/TESTING.md                 群测步骤和反馈模板
```

MVP 阶段按项目约定保留单一 `App.tsx`，方便直接阅读和 vibe coding。

## 已知限制

- 地理围栏由系统调度，不保证在越过边界的瞬间触发。
- GPS 漂移可能造成距离误差；高楼、隧道、地下交通和省电模式影响更明显。
- iOS 第三方应用不能保证在锁屏后台无限持续震动；用户打开通知后，App 内可进入持续振动的闹钟界面。
- Android v1.0.2 的地图为安全占位界面，完整地图仍待 Google Maps Key 与真机验证。
- 当前没有 Android 测试手机，APK 只完成构建产物与静态校验，启动和锁屏行为需要群友反馈。

完整验收范围见 [RELEASE_CHECKLIST.md](./RELEASE_CHECKLIST.md) 和 [docs/TESTING.md](./docs/TESTING.md)。

## 隐私

应用不要求注册账号，不包含广告或分析 SDK。定位用于在本机计算与目的地的距离。详细说明见 [PRIVACY.md](./PRIVACY.md)。

## 参与反馈

欢迎提交 Issue。为了定位后台不响、延迟或定位漂移，请附上手机型号、系统版本、权限状态、App 前后台状态和复现步骤。具体格式见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 许可

项目暂未选择开源许可证。源码目前用于公开查看、学习和协作测试；复制、再发布或商业使用前请先获得作者许可。
