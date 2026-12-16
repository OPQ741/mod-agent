/**
 * 模型档案的 schema 与用户设置映射。
 *
 * 档案本身存放在 `~/.mod/settings.json` 的 `profiles` 字段（非密配置统一进 settings）；
 * 读写由 config 层负责（`loadModelProfiles` / `saveModelProfiles`）。
 * 本文件保留在 model 层，便于模型相关代码只依赖 shared。
 */

export {
  ModelProfileSchema,
  ModelProfileIdSchema,
  MODEL_PROFILE_ID_PATTERN,
  ModelProtocolSchema,
  profileToSettingsPatch,
  type ModelProfile,
  type ModelProfileInput,
} from '../shared/model-profiles'
