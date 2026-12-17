/**
 * 模型档案的 schema 与解析辅助。
 *
 * 档案存放在 `~/.mod/settings.json` 的 `profiles` 对象（对象键为档案 ID）；
 * 读写由 config 层负责（`loadModelProfiles` / `saveModelProfiles`）。
 * 本文件保留在 model 层，便于模型相关代码只依赖 shared。
 */

export {
  ModelProfileSchema,
  ModelProfilesSchema,
  ModelProfileIdSchema,
  MODEL_PROFILE_ID_PATTERN,
  ModelProtocolSchema,
  defaultBaseUrl,
  profileAuthRequired,
  profileAuthStyle,
  profileBaseUrl,
  type ModelProfile,
  type ModelProfileInput,
  type ModelProfiles,
  type ModelProtocol,
} from '../shared/model-profiles'
