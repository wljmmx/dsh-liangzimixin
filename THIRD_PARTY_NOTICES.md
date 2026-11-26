# THIRD-PARTY NOTICES

本包（`dsh-liangzimixin`）以 MIT 许可证对外发布（见 [LICENSE](LICENSE)），
其中包含以下第三方组件。请遵守各自许可证条款。

## liangzimixinPlugin SDK（vendored）

- 位置：`sdk/liangzimixinPlugin/`
- 来源：量子密信官方（TeleAgent 插件同款）SDK，随 TeleAgent 官方版本逐字节一致再分发。
- 内容：`index.cjs`（SDK 主实现）+ `quantum-sdk/`（内含 `index.cjs`、`libqss.wasm`
  量子加密 WASM 引擎、`quantum.json` 部署配置）。
- 归属与许可：属于第三方（量子秘信平台 / TeleAgent）授权再分发的二进制组件；源码级
  许可文本以其随附材料为准。此仓库未修改其内部实现。

## @deepseek-ai/schemastery 与 @deepseek-ai/cosmokit（vendored 运行时依赖）

- 位置：`vendor/node_modules/@deepseek-ai/`
- 用途：插件 Config 的 Schemastery 校验 schema 与运行时工具（DSH 同源依赖，
  打包在仓库内以保证离线可用）。
- 许可：见各包内 `package.json` / `LICENSE`。

## DeepSeek Harness 客户端依赖

本插件引用的 `@deepseek-ai/dsh-client-*` 由 DSH 运行时提供（Client 注入），
不属于本仓库再分发内容。
